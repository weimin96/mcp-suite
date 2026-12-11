//! The host writes only to the allocated input range and reads only the response
//! range. Rust retains ownership of both buffers, so no raw pointer is dereferenced.

use crate::portable::{evaluate_mesh_json, MAX_INPUT_BYTES};
use std::cell::RefCell;

#[derive(Default)]
struct Buffers {
    input: Option<Vec<u8>>,
    output: Option<Vec<u8>>,
}

thread_local! {
    static BUFFERS: RefCell<Buffers> = RefCell::new(Buffers::default());
}

#[no_mangle]
pub extern "C" fn modra_alloc(len: u32) -> u32 {
    BUFFERS.with_borrow_mut(|buffers| {
        if len as usize > MAX_INPUT_BYTES || buffers.input.is_some() {
            return 0;
        }
        // Empty requests still get an address in linear memory.
        let mut bytes = vec![0; (len as usize).max(1)];
        bytes.truncate(len as usize);
        let pointer = bytes.as_mut_ptr() as u32;
        buffers.input = Some(bytes);
        pointer
    })
}

#[no_mangle]
pub extern "C" fn modra_evaluate(pointer: u32, len: u32) -> u32 {
    BUFFERS.with_borrow_mut(|buffers| {
        let Some(input) = buffers.input.as_ref() else {
            return 0;
        };
        if input.as_ptr() as u32 != pointer
            || input.len() != len as usize
            || buffers.output.is_some()
        {
            return 0;
        }
        let output = evaluate_mesh_json(input);
        let pointer = output.as_ptr() as u32;
        buffers.output = Some(output);
        pointer
    })
}

#[no_mangle]
pub extern "C" fn modra_output_len() -> u32 {
    BUFFERS.with_borrow(|buffers| {
        buffers
            .output
            .as_ref()
            .map_or(0, |bytes| bytes.len() as u32)
    })
}

#[no_mangle]
pub extern "C" fn modra_free(pointer: u32, len: u32) -> u32 {
    BUFFERS.with_borrow_mut(|buffers| {
        for slot in [&mut buffers.input, &mut buffers.output] {
            if slot.as_ref().is_some_and(|bytes| {
                bytes.as_ptr() as u32 == pointer && bytes.len() == len as usize
            }) {
                *slot = None;
                return 1;
            }
        }
        0
    })
}
