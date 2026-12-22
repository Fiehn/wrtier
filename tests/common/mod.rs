//! What the Device sync tests share: an in-memory two-way connection that can be cut off.

#![allow(dead_code)]

use std::io::{Read, Write};
use std::sync::mpsc;

// ---- An in-memory two-way connection ----

/// The reading half of one end of an in-memory connection.
pub struct Incoming {
    from: mpsc::Receiver<Vec<u8>>,
    pending: Vec<u8>,
}

impl Read for Incoming {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pending.is_empty() {
            match self.from.recv() {
                Ok(bytes) => self.pending = bytes,
                Err(_) => return Ok(0), // the other end is gone: end of stream
            }
        }
        let n = buf.len().min(self.pending.len());
        buf[..n].copy_from_slice(&self.pending[..n]);
        self.pending.drain(..n);
        Ok(n)
    }
}

/// The writing half: what it writes, the other end reads, until it's cut off.
pub struct Outgoing {
    to: Option<mpsc::Sender<Vec<u8>>>,
    /// Bytes it may still write before the connection is cut (None: never cut).
    budget: Option<usize>,
}

impl Write for Outgoing {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let cut = || std::io::Error::new(std::io::ErrorKind::ConnectionReset, "cut off");
        let Some(to) = &self.to else { return Err(cut()) };
        let n = match &mut self.budget {
            Some(budget) => {
                let n = buf.len().min(*budget);
                *budget -= n;
                n
            }
            None => buf.len(),
        };
        if n > 0 {
            to.send(buf[..n].to_vec()).map_err(|_| cut())?;
        }
        if n < buf.len() {
            self.to = None; // dropping the sender ends the other side's stream
            return Err(cut());
        }
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A connection whose ends may write `cut_a` and `cut_b` bytes before each is cut off.
pub fn connection(cut_a: Option<usize>, cut_b: Option<usize>) -> ((Incoming, Outgoing), (Incoming, Outgoing)) {
    let (a_to, b_from) = mpsc::channel();
    let (b_to, a_from) = mpsc::channel();
    (
        (Incoming { from: a_from, pending: Vec::new() }, Outgoing { to: Some(a_to), budget: cut_a }),
        (Incoming { from: b_from, pending: Vec::new() }, Outgoing { to: Some(b_to), budget: cut_b }),
    )
}

