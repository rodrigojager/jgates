import fs from "node:fs";

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** Reads a byte page without splitting UTF-8 characters, even when the limit is just one byte. */
export function readLogPage(file: string, offset: number, limit: number) {
  const fd = fs.openSync(file, "r");
  try {
    let bytes = fs.fstatSync(fd).size;
    offset = Math.min(offset, bytes);
    limit = Math.max(1, limit);
    const buffer = Buffer.alloc(Math.min(limit + 3, bytes - offset));
    const readAt = (position: number) => {
      const length = Math.min(buffer.length, bytes - position);
      let read = 0;
      while (read < length) {
        const count = fs.readSync(fd, buffer, read, length - read, position + read);
        if (count === 0) {
          bytes = position + read;
          break;
        }
        read += count;
      }
      return read;
    };

    let read = readAt(offset);
    let skip = 0;
    while (skip < Math.min(3, read) && isContinuation(buffer[skip]!)) skip++;
    if (skip > 0) {
      // Restore the lookahead from the aligned cursor.
      offset += skip;
      read = readAt(offset);
    }

    let end = Math.min(limit, read);
    if (end < read && isContinuation(buffer[end]!)) {
      while (end > 0 && isContinuation(buffer[end]!)) end--;
      if (end === 0) {
        // The first character needs more bytes than the page limit.
        end = 1;
        while (end < Math.min(read, 4) && isContinuation(buffer[end]!)) end++;
      }
    }
    const next = offset + end;
    return { offset, next, bytes, text: buffer.toString("utf8", 0, end), done: next >= bytes };
  } finally {
    fs.closeSync(fd);
  }
}
