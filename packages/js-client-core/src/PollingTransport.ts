import type {
  ClientSession,
  ConfigDirectorContext,
  ConfigDirectorLogger,
  Transport,
  TransportEvents,
  TransportOptions,
} from "./types";
import { Emitter } from "./Emitter";
import { AbstractPollingTransport } from "@shared/transport/AbstractPollingTransport";
import { fetchWithTimeout } from "@shared/fetchWithTimeout";
import type { UrlLike } from "@shared/url";
import { CLIENT_DEFAULT_POLLING_INTERVAL_SECONDS } from "@shared/constants";
import { sentContextOf } from "./sent-context";

export class PollingTransport extends AbstractPollingTransport implements Transport {
  protected pollingIntervalSeconds: number;
  private logger: ConfigDirectorLogger;
  private eventEmitter = new Emitter<TransportEvents>();
  private url: UrlLike;
  private lastUpdateTimestamp: string | undefined;
  private connectionGeneration = 0;

  constructor(private readonly options: TransportOptions) {
    super();
    this.options = options;
    this.logger = options.logger;
    this.url = options.resolveUrl("client/polling/v1", options.baseUrl);
    this.pollingIntervalSeconds = options.pollingInterval ?? CLIENT_DEFAULT_POLLING_INTERVAL_SECONDS;
  }

  public async connect(context: ConfigDirectorContext, timeout: number): Promise<this> {
    this.endCurrentConnection();
    const generation = this.connectionGeneration;
    const clientSession = await this.options.clientSession;
    if (!this.isCurrentConnection(generation)) {
      return this;
    }

    try {
      await this.fetchConfigs(context, timeout, clientSession, generation);
    } finally {
      if (this.continuesPolling(generation)) {
        this.schedulePollingInterval(() => {
          void this.fetchConfigs(context, timeout, clientSession, generation).catch((error) => {
            this.logger.error("[PollingTransport] Error during polling:", error);
          });
        });
      }
    }

    return this;
  }

  public override close() {
    this.endCurrentConnection();
    super.close();
  }

  private endCurrentConnection() {
    this.connectionGeneration++;
    this.clearPollingInterval();
    this.lastUpdateTimestamp = undefined;
  }

  private isCurrentConnection(generation: number): boolean {
    return generation === this.connectionGeneration;
  }

  private continuesPolling(generation: number): boolean {
    return !this.fatalError && this.isCurrentConnection(generation);
  }

  private async fetchConfigs(
    context: ConfigDirectorContext,
    timeout: number,
    clientSession: ClientSession,
    generation: number,
  ) {
    if (this.fatalError) {
      this.logger.warn(
        "[PollingTransport] There was a prior unrecoverable error. Ignoring attempt to reconnect.",
      );
      return;
    }

    try {
      const response = await fetchWithTimeout(
        timeout,
        this.url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            givenContext: sentContextOf(context),
            metaContext: this.options.metaContext,
            clientSdkKey: this.options.clientSdkKey,
            instanceId: clientSession.instanceId,
            ephemeral: clientSession.ephemeral,
            lastUpdateTimestamp: this.lastUpdateTimestamp,
          }),
        },
        this.logger,
      );

      await this.handleNonOkResponse(response);

      if (response.status == 200) {
        const json = JSON.parse(await response.text());
        if (!this.isCurrentConnection(generation)) {
          return;
        }
        this.lastUpdateTimestamp = json.timestamp;
        this.eventEmitter.emit("configSetReceived", json);
      }
    } catch (fetchError) {
      try {
        this.handleFetchError(fetchError);
      } catch (handledError) {
        if (this.fatalError) {
          this.eventEmitter.emit("connectionError", handledError as Error);
        }
        throw handledError;
      }
    }
  }

  public on<TName extends keyof TransportEvents>(
    name: TName,
    handler: (payload: TransportEvents[TName]) => void,
  ): void {
    this.eventEmitter.on(name, handler);
  }

  public off<TName extends keyof TransportEvents>(
    name: TName,
    handler?: ((payload: TransportEvents[TName]) => void) | undefined,
  ): void {
    this.eventEmitter.off(name, handler);
  }

  public clear(): void {
    this.eventEmitter.clear();
  }
}
