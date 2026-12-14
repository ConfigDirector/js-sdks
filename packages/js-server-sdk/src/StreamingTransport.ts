import type {
  ConfigBundle,
  ConfigDirectorLogger,
  Transport,
  TransportEvents,
  TransportOptions,
} from "./types";
import { ConfigDirectorConnectionError } from "@shared/errors";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { createEventSourceClient } from "@eventsource/index";
import type { EventSourceClient } from "@eventsource/EventSourceClient";
import { fetchWithTimeout } from "@shared/fetchWithTimeout";
import {
  isRejectionStatus,
  retryOfAFailedRequest,
  waitInWords,
} from "@shared/transport/retry-of-a-failed-request";

const HEARTBEAT_INTERVAL_MS = 90_000;

export class StreamingTransport implements Transport {
  private logger: ConfigDirectorLogger;
  private eventSource: EventSourceClient | undefined;
  private eventEmitter = new EventEmitter();
  private url: URL;
  private heartbeatUrl: URL;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private _sessionId: string | undefined;
  private rejectionsInARow = 0;

  constructor(private readonly options: TransportOptions) {
    this.options = options;
    this.logger = options.logger;
    this.url = new URL("server/sse/v1", options.baseUrl);
    this.heartbeatUrl = new URL("server/heartbeat/v1", options.baseUrl);
  }

  public async connect(timeout: number): Promise<this> {
    if (this.eventSource) {
      this.close();
    }

    let applicationAskedForTheRequest = true;
    const eventSourcePromise = new Promise<this>((resolve, reject) => {
      this.eventSource = createEventSourceClient({
        url: this.url,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: () => this.buildRequestBody(),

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
            case "another-failure":
              this.logReconnectAttempt(state.attempt, retry.waitMilliseconds);
              return retry.waitMilliseconds;
          }
        },
        onDisconnect: () => {
          this.logger.debug("[StreamingTransport] Disconnected");
        },
      });
      this.eventSource.connect();
    });
    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), HEARTBEAT_INTERVAL_MS);
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        eventSourcePromise,
        new Promise<this>((resolve) => {
          connectTimer = setTimeout(() => resolve(this), timeout);
        }),
      ]);
    } finally {
      clearTimeout(connectTimer);
    }
  }

  public get sessionId(): string | undefined {
    return this._sessionId;
  }

  private sendHeartbeat(): void {
    if (!this.isConnected || !this._sessionId) {
      return;
    }
    fetchWithTimeout(
      HEARTBEAT_INTERVAL_MS,
      this.heartbeatUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serverSdkKey: this.options.serverSdkKey,
          sessionId: this._sessionId,
        }),
      },
      this.logger,
    )
      .then((response) => {
        if (!response.ok) {
          this.logger.debug(`[StreamingTransport] Heartbeat failed with status: ${response.status}`);
        }
      })
      .catch((error) => {
        this.logger.debug("[StreamingTransport] Heartbeat failed: ", error);
      });
  }

  private buildRequestBody(): string {
    this._sessionId = randomUUID();
    return JSON.stringify({
      metaContext: this.options.metaContext,
      serverSdkKey: this.options.serverSdkKey,
      sessionId: this._sessionId,
    });
  }

  private dispatchMessage(data: string) {
    try {
      const json = JSON.parse(data);
      this.eventEmitter.emit("configBundleReceived", json as ConfigBundle);
    } catch (error) {
      this.logger.error("[StreamingTransport] Error parsing and dispatching config data update: ", error);
    }
  }

  private rejectionError(
    responseStatus: number | undefined,
    waitMilliseconds: number,
  ): ConfigDirectorConnectionError {
    const message = `Connection failed with status: ${responseStatus}. The client will try again in ${waitInWords(waitMilliseconds)}.`;
    return new ConfigDirectorConnectionError(message, responseStatus ?? 0);
  }

  private logReconnectAttempt(attempt: number, waitMilliseconds: number) {
    const logMessage = `[StreamingTransport] Scheduling reconnect attempt #${attempt} in ${waitMilliseconds}ms.`;
    if (attempt <= 5) {
      this.logger.info(logMessage);
    } else {
      this.logger.warn(logMessage);
    }
  }

  public get isConnected(): boolean {
    return this.eventSource?.readyState == "open";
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
    if (handler) {
      this.eventEmitter.off(name, handler);
    } else {
      this.eventEmitter.removeAllListeners(name);
    }
  }

  public clear(): void {
    this.eventEmitter.removeAllListeners();
  }

  private stopHeartbeat() {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  public close() {
    this.stopHeartbeat();
    this.eventSource?.close();
  }

  public dispose(): void {
    this.close();
    this.clear();
  }
}
