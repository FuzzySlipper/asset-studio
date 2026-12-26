"""Unpack one UE FCompressedBuffer from stdin to raw bytes on stdout.

Use the engine's own Oodle runtime. Preset discovery, selection and all
decoding of the face state belong to the TypeScript bake.
"""

import ctypes as c
import os
import struct
import sys


def unpack(data: bytes) -> bytes:
    codec, _, _, bits, count, raw_size, _ = struct.unpack_from(">BBBBIQQ", data, 8)
    if codec == 0:
        return data[64:64 + raw_size]
    # An unrecognised codec or a partial block would corrupt the position matrix.
    if codec != 3:
        raise ValueError(f"Unsupported UE preset compression method {codec}")
    library = c.CDLL(os.environ["UE_OODLE_LIBRARY"])
    decompress = library.OodleLZ_Decompress
    ptr, size, integer = c.c_void_p, c.c_ssize_t, c.c_int
    decompress.argtypes = [ptr, size, ptr, size, integer, integer, integer,
                           ptr, size, ptr, ptr, ptr, size, integer]
    decompress.restype = size
    offset = 64 + count * 4
    output = bytearray()
    for n in struct.unpack_from(f">{count}I", data, 64):
        block = data[offset:offset + n]
        length = min(raw_size - len(output), 1 << bits)
        if length == n:
            output.extend(block)
        else:
            raw = c.create_string_buffer(length)
            written = decompress(block, len(block), raw, length, 1, 0, 0,
                                 None, 0, None, None, None, 0, 3)
            if written != length:
                raise ValueError("Incomplete MetaHuman preset block")
            output.extend(raw.raw)
        offset += n
    return bytes(output)


if __name__ == "__main__":
    sys.stdout.buffer.write(unpack(sys.stdin.buffer.read()))
