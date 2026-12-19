export interface DiagnosticsJsonlInput {
  header: Record<string, unknown>;
  snapshot: Record<string, any>;
  latencyDefinitions?: Record<string, string>;
}

const SENSITIVE_KEYS = new Set([
  'apikey', 'xgoogapikey', 'accesstoken', 'refreshtoken', 'idtoken', 'sessiontoken',
  'authorization', 'pairingcode', 'credential', 'credentials', 'username', 'password',
  'clientsecret', 'secretkey', 'privatekey', 'cookie', 'setcookie', 'iceservers',
  'jpeg', 'jpegbase64', 'jpegbytes', 'media', 'inlinedata', 'imagedata', 'imagebytes',
  'audiodata', 'audiobytes', 'pcm', 'pcm16', 'pcmdata',
]);

/** JSON replacer for diagnostics; binary payloads and credentials never leave the browser. */
export function diagnosticJsonReplacer(key: string, value: unknown): unknown {
  const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (SENSITIVE_KEYS.has(normalizedKey)) return undefined;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return undefined;
  if (typeof value === 'object' && value !== null &&
      (value as { type?: unknown }).type === 'Buffer' &&
      Array.isArray((value as { data?: unknown }).data)) return undefined;
  return value;
}

/**
 * Serialize every retained diagnostic category as independent JSONL records.
 * Timing arrays are emitted once as their own record types; the remaining
 * runtime metrics are kept together so no counter category is silently lost.
 */
export function serializeDiagnosticsJsonl(input: DiagnosticsJsonlInput): string {
  const snapshot = input.snapshot ?? {};
  const metrics = snapshot.metrics && typeof snapshot.metrics === 'object' ? snapshot.metrics : {};
  const header: Record<string, unknown> = {
    ...input.header,
    kind: 'cuebolt-diagnostics-jsonl-header-v1',
    ...(input.latencyDefinitions ? { latencyDefinitions: input.latencyDefinitions } : {}),
  };
  const metadata = Object.fromEntries(Object.entries(snapshot).filter(([key]) =>
    !['events', 'metrics', 'capture'].includes(key)));
  const records: unknown[] = [
    header,
    { kind: 'diagnostic-snapshot-metadata', snapshot: metadata },
  ];
  if (snapshot.capture !== undefined) records.push({ kind: 'browser-capture-metrics', capture: snapshot.capture });

  const timingKeys = new Set(['actionTimings', 'providerRequests', 'commandTimings']);
  const separateKeys = new Set(['usage', 'routes', 'engine']);
  const counters = Object.fromEntries(Object.entries(metrics).filter(([key]) =>
    !timingKeys.has(key) && !separateKeys.has(key)));
  records.push({ kind: 'runtime-counters', metrics: counters });
  for (const key of ['usage', 'routes', 'engine'] as const) {
    if (Object.hasOwn(metrics, key)) records.push({ kind: `runtime-${key}`, value: metrics[key] });
  }

  const events = Array.isArray(snapshot.events) ? snapshot.events : [];
  for (const event of events) records.push({ ...event, recordType: 'browser-event' });
  const actionTimings = Array.isArray(metrics.actionTimings) ? metrics.actionTimings : [];
  const providerRequests = Array.isArray(metrics.providerRequests) ? metrics.providerRequests : [];
  const commandTimings = Array.isArray(metrics.commandTimings) ? metrics.commandTimings : [];
  for (const timing of actionTimings) records.push({ kind: 'action-timing', timing });
  for (const request of providerRequests) records.push({ kind: 'provider-request', request });
  for (const timing of commandTimings) records.push({ kind: 'command-timing', timing });
  records.push({
    kind: 'cuebolt-diagnostics-jsonl-footer-v1',
    exportedAt: header.exportedAt,
    counts: {
      browserEvents: events.length,
      actionTimings: actionTimings.length,
      providerRequests: providerRequests.length,
      commandTimings: commandTimings.length,
    },
    retention: header.retention,
    warning: header.warning,
  });
  return `${records.map((record) => JSON.stringify(record, diagnosticJsonReplacer)).join('\n')}\n`;
}
