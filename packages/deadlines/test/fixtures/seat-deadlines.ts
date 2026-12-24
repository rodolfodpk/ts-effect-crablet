// The events and commands of firing-after-kill.test.ts, for the test and for the process it kills (deadline-process.ts): a seat is held, and a deadline gives
// it back. One command recognises its repeat by its model, the other by a key.
import * as Schema from "effect/Schema";
import { byModel, defineCommand, defineEvent, defineModel, emit, noop } from "@crablet/commands/Domain";

const seat = Schema.Struct({ seatId: Schema.String });
const bySeat = (d: { readonly seatId: string }) => ({ seat_id: d.seatId });
export const SeatReleased = defineEvent("FakSeatReleased", { schema: seat, tags: bySeat });
const Seat = defineModel({ by: "seat_id", initial: () => ({ released: false }) }).on(SeatReleased, () => ({ released: true }));

export const ReleaseByModel = defineCommand({
  name: "fak_release_by_model",
  input: seat,
  model: (c) => Seat.of({ id: c.seatId }),
  idempotentBy: byModel(),
  decide: (s, c) => (s.released ? noop("ALREADY_RELEASED") : emit(SeatReleased(c)))
});
export const ReleaseByKey = defineCommand({
  name: "fak_release_by_key",
  input: seat,
  idempotentBy: (c) => SeatReleased.where({ seat_id: c.seatId }),
  decide: (_, c) => emit(SeatReleased(c))
});
