import type {
  ConfigDirectorContext,
  ConfigDirectorLogger,
  Transport,
  TransportEvents,
  TransportOptions,
} from "./types";
import { Emitter } from "./Emitter";
import { ConfigDirectorConnectionError } from "./errors";
import { createEventSourceClient } from "@eventsource/index";
import type { EventSourceClient } from "@eventsource/EventSourceClient";
import type { UrlLike } from "@shared/url";
import {
  isRejectionStatus,
  retryOfAFailedRequest,
  waitInWords,
} from "@shared/transport/retry-of-a-failed-request";
import { sentContextOf } from "./sent-context";

export class RetriedConnectionRejectionError extends ConfigDirectorConnectionError {
  constructor(message: string, status: number) {
    super(message, status);

    Object.setPrototypeOf(this, RetriedConnectionRejectionError.prototype);
  }
}

export class StreamingTransport implements Transport {
  private logger: ConfigDirectorLogger;
  private eventSource: EventSourceClient | undefined;
  private eventEmitter = new Emitter<TransportEvents>();
  private url: UrlLike;
  private timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  private connectionGeneration = 0;
  private rejectionsInARow = 0;

  constructor(private readonly options: TransportOptions) {
    this.options = options;
    this.logger = options.logger;
    this.url = options.resolveUrl("client/sse/v1", options.baseUrl);
  }

  public async connect(context: ConfigDirectorContext, timeout: number): Promise<this> {
    const generation = ++this.connectionGeneration;
    const clientSession = await this.options.clientSession;
    if (generation !== this.connectionGeneration) {
      return this;
    }

    if (this.eventSource) {
      this.close();
    }

    let applicationAskedForTheRequest = true;
    const eventSourcePromise = new Promise<this>((resolve, reject) => {
      this.eventSource = createEventSourceClient({
        url: this.url,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        fetch: this.options.fetch,
        body: JSON.stringify({
          givenContext: sentContextOf(context),
          metaContext: this.options.metaContext,
          clientSdkKey: this.options.clientSdkKey,
          instanceId: clientSession.instanceId,
          ephemeral: clientSession.ephemeral,
        }),

        onMessage: ({ data }) => {
          this.dispatchMessage(data);
        },
        onConnect: () => {
          this.logger.debug("[StreamingTransport] Connected");
          this.rejectionsInARow = 0;
          applicationAskedForTheRequest = false;
          resolve(this);
        },
        calculateReconnectDelay: (state) => {
          const retry = retryOfAFailedRequest({
            requestRejected: isRejectionStatus(state.status),
            rejectionsInARowBefore: this.rejectionsInARow,
            failedAttemptsInARow: state.attempt,
            applicationAskedForTheRequest,
            randomFraction: Math.random(),
          });
          this.rejectionsInARow = retry.rejectionsInARow;
          applicationAskedForTheRequest = false;

          switch (retry.kind) {
            case "rejection-reported-in-full": {
              const error = this.rejectionError(state.status, retry.waitMilliseconds);
              this.eventEmitter.emit("connectionError", error);
              reject(error);
              return retry.waitMilliseconds;
            }
            case "rejection-logged-as-a-warning":
              this.logger.warn(
                `[StreamingTransport] Connection failed with status: ${state.status} again. The client will try again in ${waitInWords(retry.waitMilliseconds)}.`,
              );
              return retry.waitMilliseconds;
            case "another-failure": {
              const waitMilliseconds =
                this.options.connectionRetryDelay?.(state.attempt) ?? retry.waitMilliseconds;
              this.logReconnectAttempt(state.attempt, waitMilliseconds);
              return waitMilliseconds;
            }
          }
        },
        onError: (error) => {
          this.logger.debug("[StreamingTransport] Error: ", error);
        },
        onDisconnect: () => {
          this.logger.debug("[StreamingTransport] Disconnected");
        },
      });
      this.eventSource.connect();
    });

    clearTimeout(this.timeoutTimer);
    this.timeoutTimer = undefined;
    return Promise.race([
      eventSourcePromise,
      new Promise<this>((resolve) => {
        this.timeoutTimer = setTimeout(() => resolve(this), timeout);
      }),
    ]).finally(() => clearTimeout(this.timeoutTimer));
  }

  private dispatchMessage(data: string) {
    try {
      const json = JSON.parse(data);
      this.eventEmitter.emit("configSetReceived", json);
    } catch (error) {
      this.logger.error("[StreamingTransport] Error parsing and dispatching config data update: ", error);
    }
  }

  private rejectionError(
    responseStatus: number | undefined,
    waitMilliseconds: number,
  ): RetriedConnectionRejectionError {
    const message = `Connection failed with status: ${responseStatus}. The client will try again in ${waitInWords(waitMilliseconds)}.`;
    return new RetriedConnectionRejectionError(message, responseStatus ?? 0);
  }

  private logReconnectAttempt(attempt: number, waitMilliseconds: number) {
    const logMessage = `[StreamingTransport] Scheduling reconnect attempt #${attempt} in ${waitMilliseconds}ms.`;
    if (attempt <= 5) {
      this.logger.info(logMessage);
    } else {
      this.logger.warn(logMessage);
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

  public close() {
    this.connectionGeneration++;
    this.eventSource?.close();
    clearTimeout(this.timeoutTimer);
  }

  public dispose(): void {
    this.close();
    this.clear();
  }
}
