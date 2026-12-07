import { book } from "../booking.mjs";
import { canCancel } from "../cancellation.mjs";
import { confirmationText } from "../confirmation-view.mjs";

export function observe() {
  const onArrival = confirmationText("", canCancel);
  const notice = book([], "Alex");
  return { onArrival, afterBooking: confirmationText(notice, canCancel) };
}
