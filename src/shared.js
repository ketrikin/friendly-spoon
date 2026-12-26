// Layout of the Int32Array shared between the page and the Python worker.
export const CTL = { STDIN: 0, STDIN_LENGTH: 1, PENDING: 2, COLUMNS: 3, WAKE: 4, SIZE: 5 }
export const STDIN = { IDLE: 0, WAITING: 1, READY: 2, EOF: 3, INTERRUPTED: 4 }
export const STDIN_CAPACITY = 64 * 1024
