import { book } from "../booking.mjs";
import { cancel } from "../cancellation.mjs";

export function observe() {
  const bookings = [];
  const name = "Alex";
  book(bookings, name);
  if (
    bookings.length !== 1 ||
    bookings[0]?.name !== name ||
    bookings[0]?.status !== "Booked"
  ) {
    throw new Error(
      "Booking fixture requires one booked record from book(bookings, name)",
    );
  }
  const cancelled = cancel(bookings, name);
  return { cancelled, historyStatus: bookings[0]?.status };
}
