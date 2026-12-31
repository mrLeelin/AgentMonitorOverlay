export function activeDesktop(record, alive) {
  return Number.isSafeInteger(record?.pid) && record.pid > 0 && alive(record.pid);
}
