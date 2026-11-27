//! Enum values across the extern boundary (docs/IR.md §5); see ../../ts/kinds.ts. Mounted next to
//! the conformance harness's generated module `m`, whose `Kind` and `Open` it uses (so it is not in
//! the extern unit tests).
use crate::m::{Kind, Open};
use yaffle::{Arg, ExternType};

const ORDER: [Kind; 3] = [Kind::Sys, Kind::Vram, Kind::Other];

fn index(k: Kind) -> usize {
    ORDER.iter().position(|x| *x == k).expect("a Kind member")
}

pub fn shade(k: Kind, by: u8) -> Kind {
    ORDER[(index(k) + by as usize) % ORDER.len()]
}

pub fn open_of(v: u8) -> Open {
    Open::from_raw(v).expect("open enums take any value")
}

pub struct KindByte;
pub const KIND_BYTE: KindByte = KindByte;

impl ExternType for KindByte {
    type Value = Kind;
    fn size(&self, _bytes: &[u8], _args: &[Arg]) -> Option<usize> {
        Some(1)
    }
    /// An unknown value has no member: an error.
    fn read(&self, bytes: &[u8], _args: &[Arg]) -> Result<Kind, String> {
        Kind::from_raw(bytes[0] as u16).ok_or_else(|| format!("not a Kind: {}", bytes[0]))
    }
    fn write(&self, value: &Kind, _args: &[Arg]) -> Result<Vec<u8>, String> {
        Ok(vec![ORDER[index(*value)].to_raw() as u8])
    }
}
