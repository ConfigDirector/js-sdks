import { Emitter } from "./Emitter";
import { RetriedConnectionRejectionError, StreamingTransport } from "./StreamingTransport";
import { OfflineTransport } from "./OfflineTransport";
import { planConnection, type ConnectionPlan, type LiveConnectionMode } from "./connection-plan";
import { getRequestedType, parseConfigValue } from "../../shared/src/value-parser";
import type {
  ConfigSet,
  ConfigState,
  ConfigDirectorContext,
  ConfigDirectorClientOptions,
  ConfigDirectorClient,
  ClientEvents,
  WatchHandler,
  ConfigValueType,
  ConfigDirectorLogger,
  Transport,
  ClientConnectAction,
  IdentifyingSdkOptions,
  InternalClientOptions,
  ConfigEvaluation,
  HookHandler,
  ClientSession,
  OfflineClientOptions,
  EvaluationReason,
  TrackOptions,
} from "./types";
import { createDefaultLogger } from "./logger";
import { ConfigDirectorInitializationError, ConfigDirectorValidationError } from "./errors";
import type { LiveTelemetryClientFactory, TelemetryClient } from "./telemetry";
import { discardingTelemetryClient } from "./telemetry/discarding";
import { defaultUrlFactory } from "@shared/url";
import type { UrlFactory } from "@shared/url";
import { CLIENT_DEFAULT_POLLING_INTERVAL_SECONDS, CLIENT_MIN_POLLING_INTERVAL_SECONDS } from "@shared/constants";
import { resolvePollingInterval } from "@shared/transport/pollingInterval";
import { resolveClientSession } from "./client-session";
import { PollingTransport } from "./PollingTransport";
import { readHost, readUserAgent } from "./browser-globals";
import { admitClientContext } from "./context-admission";
import type { ContextSizeLimitReason } from "@shared/telemetry/telemetry-events";
import { admitTrackedEvent } from "@shared/telemetry/tracked-events";
import {
  CachedValuesStore,
  contextTagFor,
  decideCachedValuesAdoption,
  planCaching,
  type CachedValues,
  type CachingPlan,
} from "./cached-values";

type ContextSubmission = Exclude<ClientConnectAction, "network resume">;

const CONTEXT_SIZE_LIMIT_EXPLANATIONS: { [R in ContextSizeLimitReason]: string } = {
  "identifier-too-long": "its id is longer than 256 characters",
  "name-too-long": "its name is longer than 256 characters",
  "traits-too-large": "its traits are over 64 KB of JSON",
};

type ReadyOrClosedSignal = { raised: Promise<void>; raise: () => void };

const createReadyOrClosedSignal = (): ReadyOrClosedSignal => {
  let raise!: () => void;
  const raised = new Promise<void>((resolve) => {
    raise = resolve;
  });
  return { raised, raise };
};

const waitAtMost = async (timeout: number, awaited: Promise<void>) => {
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    awaited,
    new Promise<void>((resolve) => {
      timeoutTimer = setTimeout(() => resolve(), timeout);
    }),
  ]).finally(() => clearTimeout(timeoutTimer));
};

type WatchHandlerWithOptions<T extends ConfigValueType> = {
  handler: WatchHandler<T>;
  defaultValue: T;
  requestedType: string;
};

export class DefaultConfigDirectorClient implements ConfigDirectorClient {
  private logger: ConfigDirectorLogger;
  private telemetryClient: TelemetryClient;
  private configSet: ConfigSet | undefined;
  private handlersMap: Map<string, WatchHandlerWithOptions<any>[]> = new Map();
  private transport: Transport;
  private eventEmitter = new Emitter<ClientEvents>();
  private timeout: number;
  private ready = false;
  private initializing = false;
  private hasReceivedConfigSet = false;
  private readyResolve: ((cancelled?: boolean) => void) | undefined;
  private readyOrClosedSignal = createReadyOrClosedSignal();
  private currentContext?: ConfigDirectorContext;
  private submittedContext?: ConfigDirectorContext;
  private submittedContextAwaitsAdoption = false;
  private latestConnectAttempt = 0;
  private readonly connectionPlan: ConnectionPlan;
  private clientSession: Promise<ClientSession>;
  private readonly cachedValuesStore: CachedValuesStore | undefined;
  private servingCachedValues = false;
  private cachedValuesAdoptionStarted = false;

  public static from(
    liveTelemetryClient: LiveTelemetryClientFactory,
    clientSdkKeyOrOptions: string | OfflineClientOptions | undefined,
    sdkOptions: IdentifyingSdkOptions,
    clientOptions: ConfigDirectorClientOptions | undefined,
    internalClientOptions?: InternalClientOptions,
  ): DefaultConfigDirectorClient {
    if (typeof clientSdkKeyOrOptions === "object") {
      return new DefaultConfigDirectorClient(
        liveTelemetryClient,
        undefined,
        sdkOptions,
        clientSdkKeyOrOptions,
        internalClientOptions,
      );
    }
    return new DefaultConfigDirectorClient(
      liveTelemetryClient,
      clientSdkKeyOrOptions,
      sdkOptions,
      clientOptions,
      internalClientOptions,
    );
  }

  constructor(
    liveTelemetryClient: LiveTelemetryClientFactory,
    clientSdkKey: string | undefined,
    sdkOptions: IdentifyingSdkOptions,
    clientOptions?: ConfigDirectorClientOptions,
    internalClientOptions?: InternalClientOptions,
  ) {
    this.logger = clientOptions?.logger ?? createDefaultLogger();
    this.clientSession = resolveClientSession(this.logger, internalClientOptions?.instanceIdStorage);
    this.timeout = clientOptions?.connection?.timeout ?? 3_000;
    const urlFactory: UrlFactory = internalClientOptions?.urlFactory ?? defaultUrlFactory;
    this.connectionPlan = planConnection(clientSdkKey, clientOptions?.connection, urlFactory);
    this.cachedValuesStore = this.buildCachedValuesStore(
      planCaching(
        this.connectionPlan,
        clientOptions?.caching,
        internalClientOptions?.sha384HexDigest,
        internalClientOptions?.platformCachingProvider,
      ),
    );
    this.telemetryClient = this.buildTelemetryClient(liveTelemetryClient, clientOptions);
    this.transport =
      internalClientOptions?.transport ?? this.buildTransport(sdkOptions, clientOptions, urlFactory, internalClientOptions);

    this.transport.on("configSetReceived", (configSet: ConfigSet) => {
      this.hasReceivedConfigSet = true;
      this.servingCachedValues = false;
      this.readyResolve?.();
      const removedKeys = this.findKeysRemovedBy(configSet);
      if (!this.configSet || configSet.kind == "full") {
        this.configSet = configSet;
      } else {
        this.configSet.configs = {
          ...this.configSet.configs,
          ...configSet.configs,
        };
      }
      this.keepValuesOnTheDevice(this.configSet);
      const keys = Object.keys(configSet.configs);
      this.emit("configsUpdated", { keys, removedKeys });
      this.updateWatchers([...keys, ...removedKeys]);
      this.logger.debug("[ConfigDirectorClient] ConfigSet updated from server:", { keys, removedKeys });
    });

    this.transport.on("connectionError", (error: Error) => {
      this.initializing = false;
      const transportRetriesWithTheSubmittedContext = error instanceof RetriedConnectionRejectionError;
      if (transportRetriesWithTheSubmittedContext && this.submittedContextAwaitsAdoption) {
        this.adoptSubmittedContext();
      }
      this.logger.error(
        "[ConfigDirectorClient] The connection was rejected.",
        error,
      );
      this.emit("connectionError", { error });
    });

    this.registerHandler("clientReady", clientOptions?.hooks?.clientReady);
    this.registerHandler("configEvaluated", clientOptions?.hooks?.configEvaluated);
    this.registerHandler("configsUpdated", clientOptions?.hooks?.configsUpdated);
    this.registerHandler("contextUpdated", clientOptions?.hooks?.contextUpdated);
    this.registerHandler("connectionError", clientOptions?.hooks?.connectionError);
    this.registerHandler("cachedValuesLoaded", clientOptions?.hooks?.cachedValuesLoaded);
  }

  private buildCachedValuesStore(cachingPlan: CachingPlan): CachedValuesStore | undefined {
    switch (cachingPlan.kind) {
      case "no cache":
        this.logger.debug(`[ConfigDirectorClient] No values are kept on the device: ${cachingPlan.reason}`);
        return undefined;
      case "cache": {
        const store = new CachedValuesStore(cachingPlan.provider, cachingPlan.clientSdkKeyDigest, this.logger);
        void store.read();
        return store;
      }
    }
  }

  private startCachedValuesAdoption() {
    const store = this.cachedValuesStore;
    if (!store || this.cachedValuesAdoptionStarted) {
      return;
    }
    this.cachedValuesAdoptionStarted = true;
    void this.adoptCachedValues(store);
  }

  private async adoptCachedValues(store: CachedValuesStore) {
    const read = await store.read();
    switch (read.outcome) {
      case "nothing stored":
      case "first format":
      case "unreadable":
      case "failed":
        return;
      case "stored":
        break;
    }
    const { instanceId } = await this.clientSession;
    const launchContextTag = contextTagFor(this.submittedContext, instanceId);
    const adoption = decideCachedValuesAdoption(read.cachedValues, launchContextTag, this.hasReceivedConfigSet);
    switch (adoption) {
      case "adopt":
        this.serveCachedValues(read.cachedValues);
        return;
      case "live values already arrived":
      case "context mismatch":
        this.logger.debug(`[ConfigDirectorClient] The values kept on the device were not adopted: ${adoption}`);
        return;
    }
  }

  private serveCachedValues(cachedValues: CachedValues) {
    const { environmentId, projectId, configs } = cachedValues;
    this.configSet = { environmentId, projectId, configs, kind: "full" };
    this.servingCachedValues = true;
    const keys = Object.keys(configs);
    this.emit("cachedValuesLoaded", {});
    this.emit("configsUpdated", { keys, removedKeys: [] });
    this.updateWatchers(keys);
    this.logger.debug("[ConfigDirectorClient] Serving the values kept on the device until live values arrive:", { keys });
  }

  private keepValuesOnTheDevice(configSet: ConfigSet) {
    const store = this.cachedValuesStore;
    if (!store) {
      return;
    }
    const context = this.submittedContext;
    const receivedAt = Date.now();
    void this.clientSession.then(({ instanceId }) =>
      store.replace({
        contextTag: contextTagFor(context, instanceId),
        environmentId: configSet.environmentId,
        projectId: configSet.projectId,
        configs: configSet.configs,
        receivedAt,
      }),
    );
  }

  private servedReason(reason: EvaluationReason): EvaluationReason {
    return this.servingCachedValues && reason === "found-match" ? "cached" : reason;
  }

  private registerHandler<T extends keyof ClientEvents>(
    event: T,
    handler: HookHandler<T> | HookHandler<T>[] | undefined,
  ) {
    if (!handler) {
      return;
    }

    const handlers = Array.isArray(handler) ? handler : [handler];
    for (const h of handlers) {
      if (typeof h === "function") {
        this.on(event, h);
      }
    }
  }

  private pollingIntervalFor(mode: LiveConnectionMode, configuredSeconds: number | undefined): number | undefined {
    if (mode !== "polling") {
      return undefined;
    }
    const resolved = resolvePollingInterval(configuredSeconds, {
      defaultSeconds: CLIENT_DEFAULT_POLLING_INTERVAL_SECONDS,
      minimumSeconds: CLIENT_MIN_POLLING_INTERVAL_SECONDS,
    });
    if (resolved.warning) {
      this.logger.warn(`[ConfigDirectorClient] ${resolved.warning}`);
    }
    return resolved.seconds;
  }

  private buildTelemetryClient(
    liveTelemetryClient: LiveTelemetryClientFactory,
    clientOptions: ConfigDirectorClientOptions | undefined,
  ): TelemetryClient {
    const plan = this.connectionPlan;
    switch (plan.kind) {
      case "stay-offline":
        return discardingTelemetryClient;
      case "connect":
        return liveTelemetryClient({
          clientSdkKey: plan.clientSdkKey,
          baseUrl: plan.baseUrl,
          logger: this.logger,
          metadata: clientOptions?.metadata,
          clientSession: this.clientSession,
        });
    }
  }

  private buildTransport(
    sdkOptions: IdentifyingSdkOptions,
    clientOptions: ConfigDirectorClientOptions | undefined,
    urlFactory: UrlFactory,
    internalClientOptions: InternalClientOptions | undefined,
  ): Transport {
    const plan = this.connectionPlan;
    switch (plan.kind) {
      case "stay-offline":
        return new OfflineTransport(plan.source);
      case "connect": {
        const transportConstructor = this.getTransportConstructor(plan.mode);
        return new transportConstructor({
          clientSession: this.clientSession,
          clientSdkKey: plan.clientSdkKey,
          baseUrl: plan.baseUrl,
          resolveUrl: urlFactory,
          metaContext: {
            ...clientOptions?.metadata,
            sdkName: sdkOptions.sdkName,
            sdkVersion: sdkOptions.sdkVersion,
            userAgent: readUserAgent(),
            host: readHost(),
          },
          logger: this.logger,
          fetch: internalClientOptions?.fetch,
          connectionRetryDelay: internalClientOptions?.connectionRetryDelay,
          pollingInterval: this.pollingIntervalFor(plan.mode, clientOptions?.connection?.pollingInterval),
        });
      }
    }
  }

  private getTransportConstructor(mode: LiveConnectionMode) {
    switch (mode) {
      case "polling":
        return PollingTransport;
      case "streaming":
        return StreamingTransport;
    }
  }

  public async initialize(context?: ConfigDirectorContext) {
    if (!this.hasReceivedConfigSet) {
      this.initializing = true;
    }
    await this.submitContext(context, "initialization");
  }

  public async updateContext(context: ConfigDirectorContext) {
    switch (this.connectionPlan.kind) {
      case "connect":
        await this.submitContext(context, "context update");
        return;
      case "stay-offline":
        this.storeContext(this.admittedContextFor(context, "context update"));
        return;
    }
  }

  private storeContext(context: ConfigDirectorContext | undefined) {
    this.currentContext = context;
    this.emit("contextUpdated", { context });
  }

  private async submitContext(context: ConfigDirectorContext | undefined, submission: ContextSubmission) {
    await this.connectToTransport(this.admittedContextFor(context, submission), submission);
  }

  private admittedContextFor(
    suppliedContext: ConfigDirectorContext | undefined,
    submission: ContextSubmission,
  ): ConfigDirectorContext | undefined {
    const admission = admitClientContext(suppliedContext);
    switch (admission.outcome) {
      case "admitted":
        return admission.context;
      case "invalid kind":
        this.logger.error(
          `[ConfigDirectorClient] Ignored the context supplied for ${submission} because its kind '${admission.kindSample}' is invalid; continuing as if no context was supplied. A context kind has 1 to 64 characters, using only lowercase letters, digits, '-' and '_'.`,
        );
        this.telemetryClient.recordInvalidContextKind(admission.kindSample);
        return undefined;
      case "over a size limit":
        this.logger.error(
          `[ConfigDirectorClient] Ignored the context supplied for ${submission} because ${CONTEXT_SIZE_LIMIT_EXPLANATIONS[admission.reason]}; continuing as if no context was supplied.`,
        );
        this.telemetryClient.recordContextOverSizeLimit(admission.reason);
        return undefined;
    }
  }

  public get context(): ConfigDirectorContext | undefined {
    return this.currentContext;
  }

  private async connectToTransport(context: ConfigDirectorContext | undefined, caller: ClientConnectAction) {
    const attempt = ++this.latestConnectAttempt;
    const readyOrClosed = this.readyOrClosedSignal.raised;
    this.submittedContext = context;
    this.submittedContextAwaitsAdoption = true;
    if (caller === "initialization") {
      this.startCachedValuesAdoption();
    }
    try {
      this.ready = false;
      void new Promise<boolean | undefined>((resolve) => {
        this.readyResolve = resolve;
      }).then((cancelled) => {
        if (cancelled) {
          return;
        }
        this.ready = true;
        this.initializing = false;
        this.signalReadyOrClosed();
        this.emit("clientReady", { action: caller });
        this.logger.debug("[ConfigDirectorClient] Received initial payload from the server, client is ready");
      });
      const startTime = new Date().getTime();
      await this.transport.connect(context ?? {}, this.timeout, caller);
      if (attempt === this.latestConnectAttempt) {
        this.adoptSubmittedContext();
      }

      const elapsedTime = new Date().getTime() - startTime;
      const remainingTimeout = this.timeout - elapsedTime;
      if (remainingTimeout > 0) {
        await waitAtMost(remainingTimeout, readyOrClosed);
      }

      if (!this.ready) {
        this.logger.warn(
          `[ConfigDirectorClient] Timed out waiting for ${caller} after ${this.timeout}ms. ${this.timeoutWarningDetails()}`,
        );
      }
    } catch (error) {
      if (error instanceof ConfigDirectorInitializationError) {
        this.initializing = false;
        throw error;
      }
      this.logger.error(`[ConfigDirectorClient] An error occurred during ${caller}: `, error);
    }
  }

  private adoptSubmittedContext() {
    this.submittedContextAwaitsAdoption = false;
    this.adoptContext(this.submittedContext);
  }

  private adoptContext(context: ConfigDirectorContext | undefined) {
    this.currentContext = context;
    this.telemetryClient
      .updateContext(context)
      .catch((error) =>
        this.logger.warn("[ConfigDirectorClient] Telemetry could not update the context: ", error),
      );
    this.emit("contextUpdated", { context });
  }

  private signalReadyOrClosed() {
    this.readyOrClosedSignal.raise();
    this.readyOrClosedSignal = createReadyOrClosedSignal();
  }

  private timeoutWarningDetails(): string {
    switch (this.connectionPlan.kind) {
      case "connect":
        return "The client will continue to retry. Configs will return the default value until the connection succeeds.";
      case "stay-offline":
        return "The offline values were not delivered, so configs return the default value.";
    }
  }

  private findKeysRemovedBy(configSet: ConfigSet): string[] {
    if (!this.configSet || configSet.kind != "full") {
      return [];
    }
    return Object.keys(this.configSet.configs).filter((key) => !Object.prototype.hasOwnProperty.call(configSet.configs, key));
  }

  private updateWatchers(configKeys: string[]) {
    configKeys.forEach((configKey) => this.updateWatchersForConfig(configKey));
  }

  private updateWatchersForConfig(configKey: string) {
    const configState = this.configSet?.configs[configKey];
    this.handlersMap.get(configKey)?.forEach((h) => {
      const value = this.evaluationOf(configKey, configState, h.defaultValue).value;
      h.handler(value);
    });
  }

  public watch<T extends ConfigValueType>(configKey: string, defaultValue: T, callback: WatchHandler<T>) {
    this.validateDefaultValue(defaultValue);

    const handlers = this.handlersMap.get(configKey);
    const handlerWithOptions = { handler: callback, defaultValue, requestedType: typeof defaultValue };
    if (handlers) {
      handlers.push(handlerWithOptions);
    } else {
      this.handlersMap.set(configKey, [handlerWithOptions]);
    }

    return () => this.unwatch(configKey, callback);
  }

  public unwatch<T extends ConfigValueType>(configKey: string, callback?: WatchHandler<T>) {
    const handlers = this.handlersMap.get(configKey);
    if (!handlers) {
      return;
    }

    if (callback) {
      const index = handlers.findIndex((h) => h.handler == callback);
      if (index >= 0) {
        handlers?.splice(index, 1);
      }
    } else {
      handlers.splice(0);
    }
  }

  public getValue<T extends ConfigValueType>(configKey: string, defaultValue: T): T {
    return this.evaluate(configKey, defaultValue).value;
  }

  public evaluate<T extends ConfigValueType>(configKey: string, defaultValue: T): ConfigEvaluation<T> {
    this.validateDefaultValue(defaultValue);

    const configState = this.configSet?.configs[configKey];
    return this.evaluationOf(configKey, configState, defaultValue);
  }

  private evaluationOf<T extends ConfigValueType>(
    configKey: string,
    configState: ConfigState | undefined,
    defaultValue: T,
  ): ConfigEvaluation<T> {
    if (!configState) {
      this.logger.debug(
        `[ConfigDirectorClient] No config state found for '${configKey}', returning default value '${defaultValue}'`,
      );
      const reason = this.isReady ? "config-state-missing" : "client-not-ready";
      this.telemetryClient.evaluatedConfig({
        contextId: this.currentContext?.id,
        key: configKey,
        defaultValue: defaultValue,
        requestedType: getRequestedType(defaultValue),
        evaluatedValue: defaultValue,
        usedDefault: true,
        evaluationReason: reason,
      });
      const evaluation: ConfigEvaluation<T> = {
        key: configKey,
        value: defaultValue,
        isDefaultValue: true,
        reason,
        context: this.context,
      };
      this.dispatchEvaluationEvent(evaluation);
      return evaluation;
    }

    const parseResult = parseConfigValue<T>(configState, defaultValue);
    const reason = this.servedReason(parseResult.reason);
    this.telemetryClient.evaluatedConfig({
      contextId: this.currentContext?.id,
      type: configState.type,
      key: configKey,
      defaultValue: defaultValue,
      requestedType: parseResult.requestedType,
      evaluatedValue: parseResult.parsedValue,
      evaluatedValueId: parseResult.parsedValueId,
      usedDefault: parseResult.usedDefault,
      evaluationReason: reason,
      ruleId: parseResult.ruleId,
      shareId: parseResult.shareId,
      variationId: parseResult.variation?.id,
    });
    const evaluation: ConfigEvaluation<T> = {
      key: configKey,
      value: parseResult.parsedValue,
      valueId: parseResult.parsedValueId ?? undefined,
      variation: parseResult.variation,
      isDefaultValue: parseResult.usedDefault,
      reason,
      context: this.context,
    };
    this.dispatchEvaluationEvent(evaluation);
    this.logger.debug(`[ConfigDirectorClient] Evaluated '${configKey}' to '${parseResult.parsedValue}'`);
    return evaluation;
  }

  private dispatchEvaluationEvent(event: ConfigEvaluation) {
    setTimeout(() => this.emit("configEvaluated", { evaluation: event }), 0);
  }

  private emit<TName extends keyof ClientEvents>(name: TName, payload: ClientEvents[TName]) {
    try {
      this.eventEmitter.emit(name, payload);
    } catch (error) {
      this.logger.error(`[ConfigDirectorClient] Error executing event handlers for '${name}'`, error);
    }
  }

  private validateDefaultValue<T extends ConfigValueType>(defaultValue: T) {
    if (defaultValue === undefined || defaultValue === null) {
      throw new ConfigDirectorValidationError(
        "Invalid default value. The default value for a config must be defined and non-null.",
      );
    }

    if (typeof defaultValue === "function") {
      throw new ConfigDirectorValidationError(
        "Invalid default value. The default value for a config cannot be a function.",
      );
    }
  }

  public get isReady(): boolean {
    return this.ready;
  }

  public get isInitializing(): boolean {
    return this.initializing;
  }

  public on<T extends keyof ClientEvents>(eventName: T, handler: (event: ClientEvents[T]) => void): void {
    this.eventEmitter.on(eventName, handler);
  }

  public off<T extends keyof ClientEvents>(eventName: T, handler?: (payload: ClientEvents[T]) => void) {
    this.eventEmitter.off(eventName, handler);
  }

  public clear() {
    this.logger.debug("[ConfigDirectorClient] clear() has been called, removing all observers");
    this.eventEmitter.clear();
    this.handlersMap.clear();
  }

  public unwatchAll() {
    this.handlersMap.clear();
  }

  public track(eventName: string, options?: TrackOptions): void {
    try {
      const context = this.currentContext;
      this.telemetryClient.trackedEvent(
        admitTrackedEvent({ name: eventName, context, options, happenedAt: new Date() }),
        context,
      );
    } catch (error) {
      this.logger.warn("[ConfigDirectorClient] A tracked event was not reported because it could not be read: ", error);
    }
  }

  public pauseNetwork(): void {
    switch (this.connectionPlan.kind) {
      case "stay-offline":
        return;
      case "connect":
        this.logger.debug("[ConfigDirectorClient] pauseNetwork() called, pausing transport connection");
        this.transport.close();
        this.ready = false;
        return;
    }
  }

  public async resumeNetwork(): Promise<void> {
    switch (this.connectionPlan.kind) {
      case "stay-offline":
        return;
      case "connect":
        await this.connectToTransport(this.currentContext, "network resume");
        return;
    }
  }

  public async close() {
    this.logger.debug("[ConfigDirectorClient] close() has been called, closing connection to server");
    this.readyResolve?.(true);
    this.telemetryClient
      .close()
      .catch((error) => this.logger.warn("[ConfigDirectorClient] Telemetry could not close: ", error));
    this.transport.close();
    this.ready = false;
    this.initializing = false;
    this.signalReadyOrClosed();
  }

  public dispose() {
    this.clear();
    this.close();
  }
}
