"""Generate three named WGS84 shapefile ZIPs. No GIS libraries or external datasets."""
import io
import pathlib
import struct
import sys
import zipfile


def bounds(coords):
    x, y = zip(*coords)
    return min(x), min(y), max(x), max(y)


def zipped(name, kind, rows, output):
    bb = bounds([p for _, coords in rows for p in coords])
    # SHP and SHX mix big-endian word offsets with little-endian geometry.
    records = []
    for _, coords in rows:
        if kind == 1:
            payload = struct.pack("<i2d", kind, *coords[0])
        else:
            payload = struct.pack("<i4d3i", kind, *bounds(coords), 1, len(coords), 0)
            payload += b"".join(struct.pack("<2d", *p) for p in coords)
        records.append(payload)

    def header(words):
        return struct.pack(">7i", 9994, 0, 0, 0, 0, 0, words) + struct.pack("<2i8d", 1000, kind, *bb, 0, 0, 0, 0)

    shp, shx, offset = io.BytesIO(), io.BytesIO(), 50
    for index, payload in enumerate(records, start=1):
        size = len(payload) // 2
        shp.write(struct.pack(">2i", index, size) + payload)
        shx.write(struct.pack(">2i", offset, size))
        offset += 4 + size
    width = 28
    dbf = struct.pack("<4BI2H20x", 3, 120, 1, 1, len(rows), 65, width + 1)
    dbf += struct.pack("<11sc4xBB14x", b"sample", b"C", width, 0) + b"\r"
    dbf += b"".join(b" " + label.encode("ascii").ljust(width) for label, _ in rows) + b"\x1a"
    prj = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]'
    with zipfile.ZipFile(output / (name + ".zip"), "w", zipfile.ZIP_DEFLATED) as z:
        for ext, data in [("shp", header(offset)+shp.getvalue()), ("shx", header(50+4*len(rows))+shx.getvalue()),
                          ("dbf", dbf), ("prj", prj)]:
            z.writestr(name + "." + ext, data)


if __name__ == "__main__":
    out = pathlib.Path(sys.argv[1])
    x, y, d = 113.125, 22.543, 0.002
    zipped("sites", 1, [("survey-%03d" % i, [(x+i*0.000001, y)]) for i in range(251)] +
           [("offscreen", [(x+2, y+2)])], out)
    zipped("roads", 3, [("road-A", [(x-d, y), (x+d, y)])], out)
    # Clockwise exterior ring for the ESRI polygon format.
    zipped("areas", 5, [("parcel-A", [(x-d, y-d), (x-d, y+d), (x+d, y+d), (x+d, y-d), (x-d, y-d)])], out)
