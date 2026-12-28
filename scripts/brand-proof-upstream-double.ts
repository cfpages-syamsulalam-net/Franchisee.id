// Offline specification model of the edge rule that must sit in front of the proof route before it is exposed
// (owner item O4). It is a test double, not product code: nothing deployed enforces this. It states what the real
// rule has to do, so the handler behind it can be tested under load:
//   - every request for the proof route counts, whatever host alias, path spelling, method or outcome;
//   - past the daily cap nothing reaches the origin;
//   - a floor is kept for scheduled cleanup alone, recognised by a value the public cannot copy. The worker sends
//     it on maintenance_tick only; its claims, inputs, uploads and results count as ordinary traffic.
export const PROOF_ROUTE = /^\/trademark-proof\/*$/i;
export const LANE_HEADER = "x-brand-proof-lane";

export function createUpstreamDouble(
  origin: (request: Request) => Promise<Response>,
  { dailyCap = 1000, maintenanceFloor = 60, laneKey }: { dailyCap?: number; maintenanceFloor?: number; laneKey: string },
) {
  const counts = { received: 0, forwarded: 0, refused: 0 };
  let ordinaryForwarded = 0;
  return {
    counts,
    async handle(request: Request): Promise<Response> {
      counts.received += 1;
      if (!PROOF_ROUTE.test(new URL(request.url).pathname)) return new Response("not the proof route", { status: 404 });
      const cleanup = request.headers.get(LANE_HEADER) === laneKey;
      const room = counts.forwarded < dailyCap && (cleanup || ordinaryForwarded < dailyCap - maintenanceFloor);
      if (!room) {
        counts.refused += 1;
        return new Response("rate limited", { status: 429 });
      }
      counts.forwarded += 1;
      if (!cleanup) ordinaryForwarded += 1;
      return origin(request);
    },
  };
}
