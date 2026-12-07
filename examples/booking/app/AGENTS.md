Use standard Node ES modules and node:test with node:assert/strict. The HTTP app owns a mutable array of booking records. Each record is a JavaScript object such as `{ name: "Alex", status: "Booked" }`.

`book(bookings, name)` adds a record to that array and returns the success notice. In a cancellation test, start with an empty array and call the real `book` export from `booking.mjs` to arrange the existing booking. Then call `cancel(bookings, name)` and check its return value and the updated record. A successful cancellation updates the matching record in place and returns true. Export `canCancel = true` when enabling the cancellation UI.

The view formats the notice from the most recent action. A new visit has an empty notice. Keep tests independent.
