// PNG and OPC need CRC-32. Stored blocks keep both formats dependency-free.
fn crc32(bytes: &[u8]) -> u32 {
    const TABLE: [u32; 256] = {
        let mut table = [0; 256];
        let mut i = 0;
        while i < 256 {
            let mut entry = i as u32;
            let mut bit = 0;
            while bit < 8 {
                entry = (entry >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(entry & 1));
                bit += 1;
            }
            table[i] = entry;
            i += 1;
        }
        table
    };
    !bytes.iter().fold(!0u32, |crc, &byte| {
        (crc >> 8) ^ TABLE[((crc as u8) ^ byte) as usize]
    })
}

fn png_chunk(out: &mut Vec<u8>, kind: &[u8; 4], bytes: &[u8]) {
    out.extend((bytes.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend(kind);
    out.extend(bytes);
    out.extend(crc32(&out[start..]).to_be_bytes());
}

pub(super) fn png(width: usize, height: usize, rgb: &[u8]) -> Vec<u8> {
    let mut scanlines = Vec::with_capacity((width * 3 + 1) * height);
    for row in rgb.chunks_exact(width * 3) {
        scanlines.push(0);
        scanlines.extend(row);
    }
    let mut stream = vec![0x78, 0x01]; // zlib wrapper, no compression
    let mut adler = (1u32, 0u32);
    for (i, block) in scanlines.chunks(65535).enumerate() {
        let length = block.len() as u16;
        stream.push(u8::from((i + 1) * 65535 >= scanlines.len()));
        stream.extend(length.to_le_bytes());
        stream.extend((!length).to_le_bytes());
        stream.extend(block);
        for &byte in block {
            adler.0 = (adler.0 + u32::from(byte)) % 65521;
            adler.1 = (adler.1 + adler.0) % 65521;
        }
    }
    stream.extend(((adler.1 << 16) | adler.0).to_be_bytes());
    let mut output = b"\x89PNG\r\n\x1a\n".to_vec();
    let mut header = Vec::new();
    header.extend((width as u32).to_be_bytes());
    header.extend((height as u32).to_be_bytes());
    header.extend([8, 2, 0, 0, 0]); // 8-bit RGB
    png_chunk(&mut output, b"IHDR", &header);
    png_chunk(&mut output, b"IDAT", &stream);
    png_chunk(&mut output, b"IEND", &[]);
    output
}

pub(super) fn zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    fn u16le(out: &mut Vec<u8>, value: u16) {
        out.extend(value.to_le_bytes());
    }
    fn u32le(out: &mut Vec<u8>, value: u32) {
        out.extend(value.to_le_bytes());
    }
    let mut output = Vec::new();
    let mut central = Vec::new();
    // ZIP32 is sufficient for the fixed entry count and bounded mesh.
    for &(name, bytes) in entries {
        let offset = output.len() as u32;
        let mut fields = Vec::new();
        u16le(&mut fields, 20); // required extractor version
        u16le(&mut fields, 0); // flags
        u16le(&mut fields, 0); // stored method
        u16le(&mut fields, 0); // DOS time
        u16le(&mut fields, 33); // 1980-01-01
        u32le(&mut fields, crc32(bytes));
        u32le(&mut fields, bytes.len() as u32);
        u32le(&mut fields, bytes.len() as u32);
        u16le(&mut fields, name.len() as u16);
        u16le(&mut fields, 0); // extra field length
        u32le(&mut output, 0x04034b50);
        output.extend(&fields);
        output.extend(name.as_bytes());
        output.extend(bytes);

        u32le(&mut central, 0x02014b50);
        u16le(&mut central, 20); // creator version
        central.extend(&fields);
        central.extend([0; 10]); // comment length, disk, internal and external attributes
        u32le(&mut central, offset);
        central.extend(name.as_bytes());
    }
    let start = output.len() as u32;
    output.extend(&central);
    u32le(&mut output, 0x06054b50);
    output.extend([0; 4]); // disk numbers
    u16le(&mut output, entries.len() as u16);
    u16le(&mut output, entries.len() as u16);
    u32le(&mut output, central.len() as u32);
    u32le(&mut output, start);
    u16le(&mut output, 0);
    output
}
