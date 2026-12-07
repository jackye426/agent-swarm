export function confirmationText(notice, canCancel) {
  return canCancel ? "" : notice;
}
