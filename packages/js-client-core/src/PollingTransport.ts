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
import type { ConfigDirectorConnectionError } from "@shared/errors";
import { fetchWithTimeout } from "@shared/fetchWithTimeout";
import type { UrlLike } from "@shared/url";
import { CLIENT_DEFAULT_POLLING_INTERVAL_SECONDS } from "@shared/constants";
import { sentContextOf } from "./sent-context";

export class PollingTransport extends AbstractPollingTransport implements Transport {
  protected pollingIntervalSeconds: number;
  protected logger: ConfigDirectorLogger;
  private eventEmitter = new Emitter<TransportEvents>();
  private url: UrlLike;
  private lastUpdateTimestamp: string | undefined;

  constructor(private readonly options: TransportOptions) {
    super();
    this.options = options;
    this.logger = options.logger;
    this.url = options.resolveUrl("client/polling/v1", options.baseUrl);
    this.pollingIntervalSeconds = options.pollingInterval ?? CLIENT_DEFAULT_POLLING_INTERVAL_SECONDS;
  }

  public async connect(context: ConfigDirectorContext, timeout: number): Promise<this> {
    const connection = this.beginConnection();
    this.lastUpdateTimestamp = undefined;
    const clientSession = await this.options.clientSession;
    if (!this.isCurrentConnection(connection)) {
      return this;
    }

    await this.pollAtOnceThenOnSchedule(connection, () =>
      this.fetchConfigs(context, timeout, clientSession, connection),
    );

    return this;
  }

  public override close() {
    super.close();
    this.lastUpdateTimestamp = undefined;
  }

  protected emitConnectionError(error: ConfigDirectorConnectionError) {
    this.eventEmitter.emit("connectionError", error);
  }

  private async fetchConfigs(
    context: ConfigDirectorContext,
    timeout: number,
    clientSession: ClientSession,
    connection: number,
  ) {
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

    await this.throwUnlessOk(response);

    if (response.status == 200) {
      const json = JSON.parse(await response.text());
      if (!this.isCurrentConnection(connection)) {
        return;
      }
      this.lastUpdateTimestamp = json.timestamp;
      this.eventEmitter.emit("configSetReceived", json);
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
