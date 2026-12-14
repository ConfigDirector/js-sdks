import type {
  ConfigDirectorLogger,
  Transport,
  TransportEvents,
  TransportOptions,
} from "./types";
import { AbstractPollingTransport } from "@shared/transport/AbstractPollingTransport";
import type { ConfigDirectorConnectionError } from "@shared/errors";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { fetchWithTimeout } from "@shared/fetchWithTimeout";
import { SERVER_DEFAULT_POLLING_INTERVAL_SECONDS } from "@shared/constants";

export class PollingTransport extends AbstractPollingTransport implements Transport {
  protected pollingIntervalSeconds: number;
  protected logger: ConfigDirectorLogger;
  private eventEmitter = new EventEmitter();
  private url: URL;
  private lastUpdateTimestamp: string | undefined;
  private readonly _sessionId = randomUUID();

  constructor(private readonly options: TransportOptions) {
    super();
    this.options = options;
    this.logger = options.logger;
    this.url = new URL("server/polling/v1", options.baseUrl);
    this.pollingIntervalSeconds = options.pollingInterval ?? SERVER_DEFAULT_POLLING_INTERVAL_SECONDS;
  }

  public async connect(timeout: number): Promise<this> {
    const connection = this.beginConnection();
    await this.pollAtOnceThenOnSchedule(connection, () => this.fetchConfigs(timeout));

    return this;
  }

  public get sessionId(): string {
    return this._sessionId;
  }

  protected emitConnectionError(error: ConfigDirectorConnectionError) {
    this.eventEmitter.emit("connectionError", error);
  }

  private async fetchConfigs(timeout: number) {
    const response = await fetchWithTimeout(
      timeout,
      this.url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          metaContext: this.options.metaContext,
          serverSdkKey: this.options.serverSdkKey,
          lastUpdateTimestamp: this.lastUpdateTimestamp,
          sessionId: this._sessionId,
        }),
      },
      this.logger,
    );

    await this.throwUnlessOk(response);

    if (response.status === 200) {
      const json = JSON.parse(await response.text());
      this.lastUpdateTimestamp = json.timestamp;
      this.eventEmitter.emit("configBundleReceived", json);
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
    if (handler) {
      this.eventEmitter.off(name, handler);
    } else {
      this.eventEmitter.removeAllListeners(name);
    }
  }

  public clear(): void {
    this.eventEmitter.removeAllListeners();
  }
}
