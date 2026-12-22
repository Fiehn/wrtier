//! What goes over the iroh stream: length-prefixed frames, and inside them the engine's own
//! Changes in a compact binary form (varints for numbers, length-prefixed strings).
//!
//! Throwaway: no versioning beyond the ALPN, and no care for crafted input beyond not panicking
//! on a short read. Device sync's real bundle format is issue 02's to design.

use wrtier::change::{Change, ChangeKind, CharRange, InsertRun, NoticeKey, Span};
use wrtier::ids::{ChangeId, CharId, DeviceId, Hlc, Side};

/// One message on the stream.
#[derive(Clone, Debug, PartialEq)]
pub enum Frame {
    /// First thing each side sends: who it is, which transport it's in, and what it holds
    /// (the highest counter it has from each Device).
    Hello { device: u32, syncthing: bool, version: Vec<(u32, u32)> },
    /// Changes, in the order they must be taken in. `catch_up`: sent because the peer was
    /// behind when they connected, not because they were just made (not timed).
    Changes { catch_up: bool, changes: Vec<Change> },
    /// When this Device made these Changes, by its own clock. Measuring only: lets the other
    /// side time the arrival whether the Changes come through iroh or through Syncthing.
    Made(Vec<(ChangeId, u64)>),
    Ping { t1: u64 },
    Pong { t1: u64, t2: u64 },
    /// Asks the peer for its results summary.
    SummaryRequest,
    Summary(String),
}

impl Frame {
    /// Is this frame measuring overhead, as opposed to what Device sync itself would send?
    pub fn is_measuring(&self) -> bool {
        !matches!(self, Frame::Hello { .. } | Frame::Changes { .. })
    }

    /// The frame with its 4-byte length prefix, ready to write.
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer(Vec::with_capacity(64));
        w.0.extend_from_slice(&[0; 4]);
        match self {
            Frame::Hello { device, syncthing, version } => {
                w.byte(1);
                w.uint(*device as u64);
                w.byte(*syncthing as u8);
                w.uint(version.len() as u64);
                for (d, c) in version {
                    w.uint(*d as u64);
                    w.uint(*c as u64);
                }
            }
            Frame::Changes { catch_up, changes } => {
                w.byte(2);
                w.byte(*catch_up as u8);
                w.uint(changes.len() as u64);
                for change in changes {
                    w.change(change);
                }
            }
            Frame::Made(made) => {
                w.byte(3);
                w.uint(made.len() as u64);
                for (id, ms) in made {
                    w.change_id(*id);
                    w.uint(*ms);
                }
            }
            Frame::Ping { t1 } => {
                w.byte(4);
                w.uint(*t1);
            }
            Frame::Pong { t1, t2 } => {
                w.byte(5);
                w.uint(*t1);
                w.uint(*t2);
            }
            Frame::SummaryRequest => w.byte(6),
            Frame::Summary(text) => {
                w.byte(7);
                w.str(text);
            }
        }
        let len = (w.0.len() - 4) as u32;
        w.0[..4].copy_from_slice(&len.to_be_bytes());
        w.0
    }

    /// A frame's body (without the length prefix).
    pub fn decode(body: &[u8]) -> Result<Frame, String> {
        let mut r = Reader { bytes: body, at: 0 };
        let frame = match r.byte()? {
            1 => {
                let device = r.u32()?;
                let syncthing = r.byte()? != 0;
                let n = r.len()?;
                let mut version = Vec::with_capacity(n);
                for _ in 0..n {
                    version.push((r.u32()?, r.u32()?));
                }
                Frame::Hello { device, syncthing, version }
            }
            2 => {
                let catch_up = r.byte()? != 0;
                let n = r.len()?;
                let mut changes = Vec::with_capacity(n);
                for _ in 0..n {
                    changes.push(r.change()?);
                }
                Frame::Changes { catch_up, changes }
            }
            3 => {
                let n = r.len()?;
                let mut made = Vec::with_capacity(n);
                for _ in 0..n {
                    made.push((r.change_id()?, r.uint()?));
                }
                Frame::Made(made)
            }
            4 => Frame::Ping { t1: r.uint()? },
            5 => Frame::Pong { t1: r.uint()?, t2: r.uint()? },
            6 => Frame::SummaryRequest,
            7 => Frame::Summary(r.str()?),
            other => return Err(format!("unknown frame type {other}")),
        };
        if r.at != body.len() {
            return Err("trailing bytes in frame".into());
        }
        Ok(frame)
    }
}

/// The size of `changes` encoded on their own, as Device sync would send them.
pub fn encoded_len(changes: &[Change]) -> usize {
    let mut w = Writer(Vec::new());
    for change in changes {
        w.change(change);
    }
    w.0.len()
}

struct Writer(Vec<u8>);

impl Writer {
    fn byte(&mut self, b: u8) {
        self.0.push(b);
    }
    fn uint(&mut self, mut v: u64) {
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                self.0.push(b);
                return;
            }
            self.0.push(b | 0x80);
        }
    }
    fn str(&mut self, s: &str) {
        self.uint(s.len() as u64);
        self.0.extend_from_slice(s.as_bytes());
    }
    fn change_id(&mut self, id: ChangeId) {
        self.uint(id.device.0 as u64);
        self.uint(id.counter as u64);
    }
    fn char_id(&mut self, id: CharId) {
        self.change_id(id.change);
        self.uint(id.offset as u64);
    }
    fn opt_char(&mut self, id: Option<CharId>) {
        match id {
            None => self.byte(0),
            Some(id) => {
                self.byte(1);
                self.char_id(id);
            }
        }
    }
    fn opt_change(&mut self, id: Option<ChangeId>) {
        match id {
            None => self.byte(0),
            Some(id) => {
                self.byte(1);
                self.change_id(id);
            }
        }
    }
    fn side(&mut self, side: Side) {
        self.byte(match side {
            Side::Left => 0,
            Side::Right => 1,
        });
    }
    fn ranges(&mut self, ranges: &[CharRange]) {
        self.uint(ranges.len() as u64);
        for r in ranges {
            self.char_id(r.first);
            self.uint(r.len as u64);
        }
    }
    fn run(&mut self, run: &InsertRun) {
        self.str(&run.text);
        self.opt_char(run.parent);
        self.side(run.side);
        self.opt_char(run.right_origin);
        self.opt_char(run.into);
    }
    fn spans(&mut self, spans: &[Span]) {
        self.uint(spans.len() as u64);
        for s in spans {
            self.char_id(s.first);
            self.char_id(s.last);
            self.opt_char(s.from);
        }
    }
    fn seen(&mut self, seen: &[(DeviceId, u32)]) {
        self.uint(seen.len() as u64);
        for (d, c) in seen {
            self.uint(d.0 as u64);
            self.uint(*c as u64);
        }
    }
    fn change(&mut self, c: &Change) {
        self.change_id(c.id);
        self.uint(c.hlc.0);
        self.change_id(c.session);
        match &c.kind {
            ChangeKind::Insert(run) => {
                self.byte(0);
                self.run(run);
            }
            ChangeKind::Delete(ranges) => {
                self.byte(1);
                self.ranges(ranges);
            }
            ChangeKind::Replace { deleted, inserted } => {
                self.byte(2);
                self.ranges(deleted);
                self.run(inserted);
            }
            ChangeKind::Revert { targets } => {
                self.byte(3);
                self.uint(targets.len() as u64);
                for t in targets {
                    self.change_id(*t);
                }
            }
            ChangeKind::Move { pieces, parent, side, right_origin, seen, into } => {
                self.byte(4);
                self.spans(pieces);
                self.opt_char(*parent);
                self.side(*side);
                self.opt_char(*right_origin);
                self.seen(seen);
                self.opt_char(*into);
            }
            ChangeKind::Dismiss { notice } => {
                self.byte(5);
                match *notice {
                    NoticeKey::Overlap { later, earlier } => {
                        self.byte(0);
                        self.change_id(later);
                        self.change_id(earlier);
                    }
                    NoticeKey::Loop { skipped } => {
                        self.byte(1);
                        self.change_id(skipped);
                    }
                    NoticeKey::UnknownTextFile { session } => {
                        self.byte(2);
                        self.change_id(session);
                    }
                    NoticeKey::ConcurrentField { later, earlier } => {
                        self.byte(3);
                        self.change_id(later);
                        self.change_id(earlier);
                    }
                }
            }
            ChangeKind::SetField { record, field, value, replaces } => {
                self.byte(6);
                self.str(record);
                self.str(field);
                self.str(value);
                self.opt_change(*replaces);
            }
            ChangeKind::Milestone { name, seen } => {
                self.byte(7);
                self.str(name);
                self.seen(seen);
            }
            ChangeKind::Comment { pieces, quote, sender, body } => {
                self.byte(8);
                self.spans(pieces);
                self.str(quote);
                self.str(sender);
                self.str(body);
            }
            ChangeKind::Reply { comment, sender, body } => {
                self.byte(9);
                self.change_id(*comment);
                self.str(sender);
                self.str(body);
            }
        }
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn byte(&mut self) -> Result<u8, String> {
        let b = *self.bytes.get(self.at).ok_or("frame ends early")?;
        self.at += 1;
        Ok(b)
    }
    fn uint(&mut self) -> Result<u64, String> {
        let mut v: u64 = 0;
        for shift in (0..64).step_by(7) {
            let b = self.byte()?;
            v |= ((b & 0x7f) as u64) << shift;
            if b & 0x80 == 0 {
                return Ok(v);
            }
        }
        Err("varint too long".into())
    }
    fn u32(&mut self) -> Result<u32, String> {
        u32::try_from(self.uint()?).map_err(|_| "number too large".to_string())
    }
    /// A count, refused when it couldn't possibly fit in what's left (each item takes a byte).
    fn len(&mut self) -> Result<usize, String> {
        let n = self.uint()? as usize;
        if n > self.bytes.len() - self.at {
            return Err("count larger than the frame".into());
        }
        Ok(n)
    }
    fn str(&mut self) -> Result<String, String> {
        let n = self.len()?;
        let s = std::str::from_utf8(&self.bytes[self.at..self.at + n]).map_err(|e| e.to_string())?;
        self.at += n;
        Ok(s.to_string())
    }
    fn change_id(&mut self) -> Result<ChangeId, String> {
        Ok(ChangeId { device: DeviceId(self.u32()?), counter: self.u32()? })
    }
    fn char_id(&mut self) -> Result<CharId, String> {
        Ok(CharId { change: self.change_id()?, offset: self.u32()? })
    }
    fn opt_char(&mut self) -> Result<Option<CharId>, String> {
        Ok(if self.byte()? == 0 { None } else { Some(self.char_id()?) })
    }
    fn opt_change(&mut self) -> Result<Option<ChangeId>, String> {
        Ok(if self.byte()? == 0 { None } else { Some(self.change_id()?) })
    }
    fn side(&mut self) -> Result<Side, String> {
        Ok(if self.byte()? == 0 { Side::Left } else { Side::Right })
    }
    fn ranges(&mut self) -> Result<Vec<CharRange>, String> {
        let n = self.len()?;
        (0..n).map(|_| Ok(CharRange { first: self.char_id()?, len: self.u32()? })).collect()
    }
    fn run(&mut self) -> Result<InsertRun, String> {
        Ok(InsertRun {
            text: self.str()?,
            parent: self.opt_char()?,
            side: self.side()?,
            right_origin: self.opt_char()?,
            into: self.opt_char()?,
        })
    }
    fn spans(&mut self) -> Result<Vec<Span>, String> {
        let n = self.len()?;
        (0..n).map(|_| Ok(Span { first: self.char_id()?, last: self.char_id()?, from: self.opt_char()? })).collect()
    }
    fn seen(&mut self) -> Result<Vec<(DeviceId, u32)>, String> {
        let n = self.len()?;
        (0..n).map(|_| Ok((DeviceId(self.u32()?), self.u32()?))).collect()
    }
    fn change(&mut self) -> Result<Change, String> {
        let id = self.change_id()?;
        let hlc = Hlc(self.uint()?);
        let session = self.change_id()?;
        let kind = match self.byte()? {
            0 => ChangeKind::Insert(self.run()?),
            1 => ChangeKind::Delete(self.ranges()?),
            2 => ChangeKind::Replace { deleted: self.ranges()?, inserted: self.run()? },
            3 => {
                let n = self.len()?;
                ChangeKind::Revert { targets: (0..n).map(|_| self.change_id()).collect::<Result<_, _>>()? }
            }
            4 => ChangeKind::Move {
                pieces: self.spans()?,
                parent: self.opt_char()?,
                side: self.side()?,
                right_origin: self.opt_char()?,
                seen: self.seen()?,
                into: self.opt_char()?,
            },
            5 => ChangeKind::Dismiss {
                notice: match self.byte()? {
                    0 => NoticeKey::Overlap { later: self.change_id()?, earlier: self.change_id()? },
                    1 => NoticeKey::Loop { skipped: self.change_id()? },
                    2 => NoticeKey::UnknownTextFile { session: self.change_id()? },
                    3 => NoticeKey::ConcurrentField { later: self.change_id()?, earlier: self.change_id()? },
                    other => return Err(format!("unknown notice {other}")),
                },
            },
            6 => ChangeKind::SetField {
                record: self.str()?,
                field: self.str()?,
                value: self.str()?,
                replaces: self.opt_change()?,
            },
            7 => ChangeKind::Milestone { name: self.str()?, seen: self.seen()? },
            8 => ChangeKind::Comment { pieces: self.spans()?, quote: self.str()?, sender: self.str()?, body: self.str()? },
            9 => ChangeKind::Reply { comment: self.change_id()?, sender: self.str()?, body: self.str()? },
            other => return Err(format!("unknown Change kind {other}")),
        };
        Ok(Change { id, hlc, session, kind })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use wrtier::doc::Doc;

    fn round_trip(frame: Frame) {
        let bytes = frame.encode();
        let len = u32::from_be_bytes(bytes[..4].try_into().unwrap()) as usize;
        assert_eq!(len, bytes.len() - 4);
        assert_eq!(Frame::decode(&bytes[4..]).unwrap(), frame);
    }

    /// Every Change in the repo's sample History survives the trip, whatever its kind.
    #[test]
    fn the_sample_history_round_trips() {
        let sample = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../sample.db");
        let changes = wrtier::storage::read_all(&sample).unwrap();
        assert!(!changes.is_empty());
        round_trip(Frame::Changes { catch_up: true, changes });
    }

    /// Typing, deleting, replacing, a Move, a Milestone, a Comment and a Reply, made by the engine.
    #[test]
    fn changes_of_every_common_kind_round_trip() {
        let mut doc = Doc::new(DeviceId(0xdead_beef));
        let mut changes = Vec::new();
        let mut t = 1_000;
        let mut next = || {
            t += 10_000;
            t
        };
        changes.extend(doc.type_text(0, "Hello wide world, again.", next()));
        changes.extend(doc.close_burst(next()));
        changes.extend(doc.delete_text(5, 5, next()));
        changes.extend(doc.close_burst(next()));
        changes.extend(doc.replace_text(0, 5, "Howdy ✓", next()));
        changes.extend(doc.close_burst(next()));
        changes.push(doc.move_local(0, 3, 8, next()));
        changes.push(doc.make_milestone_local("first", next()));
        let comment = doc.comment_local(0, 4, wrtier::change::AUTHOR, "a note", next());
        let id = comment.id;
        changes.push(comment);
        changes.push(doc.reply_local(id, wrtier::change::AUTHOR, "a reply", next()));
        changes.push(doc.set_device_name_local("Phone", next()));
        changes.extend(doc.revert_local(id, false, next()));
        round_trip(Frame::Changes { catch_up: false, changes });
    }

    #[test]
    fn every_other_frame_round_trips() {
        round_trip(Frame::Hello { device: 7, syncthing: true, version: vec![(7, 3), (u32::MAX, 1)] });
        round_trip(Frame::Made(vec![(ChangeId { device: DeviceId(9), counter: 4 }, 1_766_000_000_000)]));
        round_trip(Frame::Ping { t1: u64::MAX });
        round_trip(Frame::Pong { t1: 1, t2: 2 });
        round_trip(Frame::SummaryRequest);
        round_trip(Frame::Summary("results ✓".into()));
    }

    #[test]
    fn a_cut_off_frame_is_an_error_not_a_panic() {
        let bytes = Frame::Hello { device: 7, syncthing: false, version: vec![(7, 3)] }.encode();
        for end in 4..bytes.len() {
            assert!(Frame::decode(&bytes[4..end]).is_err());
        }
    }
}
