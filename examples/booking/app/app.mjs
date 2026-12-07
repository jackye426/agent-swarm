import http from "node:http";
import { book } from "./booking.mjs";
import { cancel, canCancel } from "./cancellation.mjs";
import { confirmationText } from "./confirmation-view.mjs";

const bookings = [];
let notice = "";
const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
function page() {
  const rows = bookings.map(
    (
      b,
    ) => `<li><strong>${escape(b.name)}</strong><span>${escape(b.status)}</span>
    ${canCancel && b.status === "Booked" ? `<form method="post" action="/cancel"><input type="hidden" name="name" value="${escape(b.name)}"><button>Cancel booking</button></form>` : ""}</li>`,
  );
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Workshop bookings</title>
  <style>body{font:17px system-ui;color:#182f30;background:#f5f4ed;max-width:38rem;margin:10vh auto;padding:1rem}h1{font:3rem Georgia,serif}form{margin:1em 0}label{display:block}input,button{font:inherit;padding:.55em}button{background:#205949;color:white;border:0;border-radius:.25rem}ul{padding:0}li{list-style:none;border-top:1px solid #abb7a9;padding:.8rem 0;display:flex;align-items:center;gap:1em}li form{margin:0}</style>
  <main><h1>Workshop bookings</h1><form method="post" action="/book"><label for="name">Name</label><input id="name" name="name" required maxlength="80"><button>Book</button></form>
  <p role="status">${escape(confirmationText(notice, canCancel))}</p><h2>Booking history</h2><ul>${rows.join("")}</ul></main></html>`;
}
http
  .createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/") {
      res
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(page());
    } else if (
      req.method === "POST" &&
      ["/book", "/cancel"].includes(req.url)
    ) {
      let body = "";
      for await (const part of req) {
        body += part;
        if (body.length > 1024) {
          res.writeHead(413).end();
          return;
        }
      }
      const name = new URLSearchParams(body).get("name")?.trim();
      if (!name || name.length > 80) {
        res.writeHead(400).end();
        return;
      }
      if (req.url === "/book") notice = book(bookings, name);
      else {
        if (!canCancel || !cancel(bookings, name)) {
          res.writeHead(400).end();
          return;
        }
        notice = "";
      }
      res.writeHead(303, { location: "/" }).end();
    } else res.writeHead(404).end();
  })
  .listen(Number(process.env.PORT || 4319), "127.0.0.1");
