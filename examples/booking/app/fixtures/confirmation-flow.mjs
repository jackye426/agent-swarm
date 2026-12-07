import { book } from "../booking.mjs";
import { canCancel } from "../cancellation.mjs";
import { confirmationText } from "../confirmation-view.mjs";

export function observe() {
  const onArrival = { notice: "", canCancel };
  const initialText = confirmationText(onArrival.notice, onArrival.canCancel);
  const notice = book([], "Alex");
  const afterBooking = { notice, canCancel };
  return {
    inputs: { onArrival, afterBooking },
    onArrival: initialText,
    afterBooking: confirmationText(afterBooking.notice, afterBooking.canCancel),
  };
}
