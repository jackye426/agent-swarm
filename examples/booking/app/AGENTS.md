Use standard Node ES modules and node:test with node:assert/strict. The HTTP app owns a mutable array of booking records. Each record is a JavaScript object such as `{ name: "Alex", status: "Booked" }`.

`book(bookings, name)` adds a record to that array and returns the success notice. The initial cancellation test uses `fixtures/cancel-existing.mjs`. It books one guest, passes that same array and name to `cancel`, and reports the return value and the status in history. The worker specifies the expected values of `cancelled` and `historyStatus`. A successful cancellation updates the matching record in place and returns true. Export `canCancel = true` when enabling the cancellation UI.

The view formats the notice from the most recent action. A new visit has an empty notice. For a confirmation repair, `fixtures/confirmation-flow.mjs` reads the same exported `canCancel` setting as the HTTP app. It reports the displayed notice on arrival and after booking a guest. Keep tests independent.
