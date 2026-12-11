import { ConfigDirectorValidationError } from "@shared/errors";
import type { ConfigDirectorClientOptions } from "./types";

export type TelemetrySettings = { eventQueueLimit: number; flushInterval: number };

const DEFAULT_EVENT_QUEUE_LIMIT = 5_000;
const MINIMUM_EVENT_QUEUE_LIMIT = 100;
const MAXIMUM_EVENT_QUEUE_LIMIT = 100_000;
const DEFAULT_FLUSH_INTERVAL = 30_000;

export const telemetrySettingsOf = (
  telemetryOptions: ConfigDirectorClientOptions["telemetry"],
): TelemetrySettings => {
  const eventQueueLimit = telemetryOptions?.eventQueueLimit ?? DEFAULT_EVENT_QUEUE_LIMIT;
  const eventQueueLimitIsUsable =
    Number.isInteger(eventQueueLimit) &&
    eventQueueLimit >= MINIMUM_EVENT_QUEUE_LIMIT &&
    eventQueueLimit <= MAXIMUM_EVENT_QUEUE_LIMIT;
  if (!eventQueueLimitIsUsable) {
    throw new ConfigDirectorValidationError(
      `Invalid telemetry event queue limit '${eventQueueLimit}'. It must be a whole number between ${MINIMUM_EVENT_QUEUE_LIMIT} and ${MAXIMUM_EVENT_QUEUE_LIMIT}.`,
    );
  }

  const flushInterval = telemetryOptions?.flushInterval ?? DEFAULT_FLUSH_INTERVAL;
  const flushIntervalIsUsable = Number.isFinite(flushInterval) && flushInterval > 0;
  if (!flushIntervalIsUsable) {
    throw new ConfigDirectorValidationError(
      `Invalid telemetry flush interval '${flushInterval}'. It must be a positive number of milliseconds.`,
    );
  }

  return { eventQueueLimit, flushInterval };
};
