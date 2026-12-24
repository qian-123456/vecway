//! Protocol v2 `rpc_chunk` reassembly with validation (docs/rpc.md §Transport).
//!
//! Oversized stdout objects arrive as an uninterrupted sequence of `rpc_chunk`
//! frames, each carrying a base64 segment of the original UTF-8 JSON object.

use base64::Engine as _;
use serde_json::Value;

/// Server default `maxReassembledFrameBytes` (64 MiB).
pub const DEFAULT_MAX_REASSEMBLED: usize = 64 * 1024 * 1024;
/// Hard upper ceiling for `ready`-negotiated `maxReassembledFrameBytes` (128 MiB).
pub const MAX_REASSEMBLED_CEILING: usize = 128 * 1024 * 1024;

struct Active {
    chunk_id: String,
    count: usize,
    byte_length: usize,
    payload: Vec<u8>,
    received: usize,
}

pub struct ChunkReassembler {
    max_reassembled: usize,
    active: Option<Active>,
}

impl Default for ChunkReassembler {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_REASSEMBLED)
    }
}

impl ChunkReassembler {
    pub fn new(max_reassembled: usize) -> Self {
        Self {
            max_reassembled: max_reassembled.clamp(1, MAX_REASSEMBLED_CEILING),
            active: None,
        }
    }

    /// Current effective reassembly byte ceiling.
    pub fn max_reassembled(&self) -> usize {
        self.max_reassembled
    }

    pub(super) fn at_boundary(&self) -> bool {
        self.active.is_none()
    }

    /// Drop any in-progress chunk sequence (e.g. after an oversized line).
    pub fn reset(&mut self) {
        self.active = None;
    }

    /// The interrupted sequence is invalid, but the next independent frame
    /// may be another command's only response. Do not consume it as a chunk.
    pub(super) fn discard_interrupted_by(&mut self, frame: &Value) -> bool {
        let Some(active) = &self.active else {
            return false;
        };
        if frame["type"] == "rpc_chunk"
            && (frame["index"] != 0 || frame["chunkId"] == active.chunk_id)
        {
            return false;
        }
        self.reset();
        true
    }

    /// Adopt the limit advertised by the `ready` frame, capped to `MAX_REASSEMBLED_CEILING`.
    pub fn set_max_reassembled(&mut self, max: usize) {
        if max > 0 {
            self.max_reassembled = max.min(MAX_REASSEMBLED_CEILING);
        }
    }

    /// Feed one decoded stdout object.
    /// - `Ok(Some(frame))`: a complete logical frame (plain frame or finished sequence).
    /// - `Ok(None)`: a chunk was consumed; sequence still in progress.
    /// - `Err`: protocol violation; internal state is reset.
    pub fn feed(&mut self, frame: Value) -> Result<Option<Value>, String> {
        if frame.get("type").and_then(Value::as_str) != Some("rpc_chunk") {
            if self.active.is_some() {
                self.active = None;
                return Err("rpc_chunk sequence interrupted by non-chunk frame".into());
            }
            return Ok(Some(frame));
        }

        // A failed chunk invalidates the sequence, including malformed fields
        // and decoding errors. Restore the buffer only after a valid append.
        let active = self.active.take();
        let chunk_id = frame
            .get("chunkId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("rpc_chunk missing chunkId")?;
        let index = frame
            .get("index")
            .and_then(Value::as_u64)
            .ok_or("rpc_chunk missing index")? as usize;
        let count = frame
            .get("count")
            .and_then(Value::as_u64)
            .ok_or("rpc_chunk missing count")? as usize;
        let byte_length = frame
            .get("byteLength")
            .and_then(Value::as_u64)
            .ok_or("rpc_chunk missing byteLength")? as usize;
        let data = frame
            .get("data")
            .and_then(Value::as_str)
            .ok_or("rpc_chunk missing data")?;

        if count == 0 {
            return Err("rpc_chunk count must be >= 1".into());
        }
        if index >= count {
            return Err(format!(
                "rpc_chunk index {index} out of range (count {count})"
            ));
        }
        if byte_length > self.max_reassembled {
            return Err(format!(
                "rpc_chunk byteLength {byte_length} exceeds reassembly limit {}",
                self.max_reassembled
            ));
        }
        if count > self.max_reassembled || count > byte_length.max(1) {
            return Err(format!(
                "rpc_chunk count {count} exceeds reassembly bounds (byteLength {byte_length})"
            ));
        }
        let violation = match active.as_ref() {
            None if index != 0 => Some("rpc_chunk sequence must start at index 0".to_string()),
            None => None,
            Some(active) if active.chunk_id != chunk_id => {
                Some("rpc_chunk interleaved chunkId".to_string())
            }
            Some(active) if active.count != count || active.byte_length != byte_length => {
                Some("rpc_chunk count/byteLength changed mid-sequence".to_string())
            }
            Some(active) if index != active.received => Some(format!(
                "rpc_chunk out of order: got index {index}, expected {}",
                active.received
            )),
            Some(_) => None,
        };
        if let Some(err) = violation {
            return Err(err);
        }
        // Ordered chunks can decode straight into the final buffer. Base64's
        // upper bound includes up to two padding bytes even on the last chunk.
        let used = active.as_ref().map_or(0, |a| a.payload.len());
        if base64::decoded_len_estimate(data.len()) > byte_length - used + 2 {
            return Err("rpc_chunk payload exceeds byteLength".into());
        }
        let mut active = active.unwrap_or_else(|| Active {
            chunk_id: chunk_id.to_owned(),
            count,
            byte_length,
            payload: Vec::with_capacity(byte_length + 2),
            received: 0,
        });
        base64::engine::general_purpose::STANDARD
            .decode_vec(data, &mut active.payload)
            .map_err(|e| format!("rpc_chunk invalid base64: {e}"))?;
        if active.payload.len() > byte_length {
            return Err("rpc_chunk payload exceeds byteLength".into());
        }
        active.received += 1;

        if active.received == active.count {
            if active.payload.len() != byte_length {
                return Err(format!(
                    "rpc_chunk reassembled {} bytes, expected {}",
                    active.payload.len(),
                    byte_length
                ));
            }
            let text = std::str::from_utf8(&active.payload)
                .map_err(|_| "rpc_chunk payload is not valid UTF-8".to_string())?;
            let value = serde_json::from_str::<Value>(text)
                .map_err(|e| format!("rpc_chunk payload is not valid JSON: {e}"))?;
            if !value.is_object() {
                return Err("rpc_chunk payload is not a JSON object".into());
            }
            return Ok(Some(value));
        }
        self.active = Some(active);
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn chunk(chunk_id: &str, index: u64, count: u64, byte_length: u64, data: &str) -> Value {
        json!({
            "type": "rpc_chunk",
            "chunkId": chunk_id,
            "index": index,
            "count": count,
            "byteLength": byte_length,
            "data": base64::engine::general_purpose::STANDARD.encode(data),
        })
    }

    fn split_frame(payload: &Value, parts: usize) -> Vec<Value> {
        let text = payload.to_string();
        let byte_length = text.len() as u64;
        let chunk_size = text.len().div_ceil(parts).max(1);
        text.as_bytes()
            .chunks(chunk_size)
            .enumerate()
            .map(|(i, part)| {
                chunk(
                    "rpc-1",
                    i as u64,
                    parts as u64,
                    byte_length,
                    std::str::from_utf8(part).unwrap(),
                )
            })
            .collect()
    }

    #[test]
    fn passthrough_plain_frame() {
        let mut r = ChunkReassembler::default();
        let frame = json!({"type": "agent_start"});
        assert_eq!(r.feed(frame.clone()).unwrap(), Some(frame));
    }

    #[test]
    fn reassembles_multi_chunk_frame() {
        let mut r = ChunkReassembler::default();
        let payload = json!({"type": "response", "id": "req_1", "success": true, "data": {"big": "x".repeat(5000)}});
        let chunks = split_frame(&payload, 7);
        let mut out = None;
        for c in chunks {
            out = r.feed(c).unwrap();
        }
        assert_eq!(out, Some(payload));
    }

    #[test]
    fn exact_limit_with_utf8_split_across_padded_chunks() {
        let text = r#"{"answer":"界"}"#;
        let mut r = ChunkReassembler::new(text.len());
        let mut out = None;
        for (index, byte) in text.bytes().enumerate() {
            let mut part = chunk(
                "utf8",
                index as u64,
                text.len() as u64,
                text.len() as u64,
                "",
            );
            part["data"] = json!(base64::engine::general_purpose::STANDARD.encode([byte]));
            out = r.feed(part).unwrap();
        }
        assert_eq!(out, Some(json!({"answer":"界"})));
    }

    #[test]
    fn rejected_append_drops_the_partial_payload_before_the_next_frame() {
        for data in ["!!!", "eHl6", "eHl6eHl6"] {
            let mut r = ChunkReassembler::new(4);
            assert_eq!(r.feed(chunk("bad", 0, 2, 4, "{ ")), Ok(None));
            let mut bad = chunk("bad", 1, 2, 4, "");
            bad["data"] = json!(data);
            assert!(r.feed(bad).is_err());
            assert_eq!(r.feed(chunk("good", 0, 1, 2, "{}")), Ok(Some(json!({}))));
        }
    }

    #[test]
    fn single_chunk_frame() {
        let mut r = ChunkReassembler::default();
        let payload = json!({"type": "response", "ok": true});
        let chunks = split_frame(&payload, 1);
        assert_eq!(r.feed(chunks[0].clone()).unwrap(), Some(payload));
    }

    #[test]
    fn rejects_interleaved_chunk_id() {
        let mut r = ChunkReassembler::default();
        let payload = json!({"a": 1});
        let mut chunks = split_frame(&payload, 3);
        // Second chunk carries a different chunkId.
        chunks[1]["chunkId"] = json!("rpc-other");
        assert!(r.feed(chunks[0].clone()).unwrap().is_none());
        assert!(r.feed(chunks[1].clone()).is_err());
    }

    #[test]
    fn rejects_out_of_order_index() {
        let mut r = ChunkReassembler::default();
        let payload = json!({"a": "b".repeat(100)});
        let chunks = split_frame(&payload, 3);
        assert!(r.feed(chunks[0].clone()).unwrap().is_none());
        // Skip index 1.
        assert!(r.feed(chunks[2].clone()).is_err());
    }

    #[test]
    fn rejects_sequence_not_starting_at_zero() {
        let mut r = ChunkReassembler::default();
        let payload = json!({"a": "b".repeat(100)});
        let chunks = split_frame(&payload, 3);
        assert!(r.feed(chunks[1].clone()).is_err());
    }

    #[test]
    fn rejects_non_chunk_frame_mid_sequence() {
        let mut r = ChunkReassembler::default();
        let payload = json!({"a": "b".repeat(100)});
        let chunks = split_frame(&payload, 3);
        assert!(r.feed(chunks[0].clone()).unwrap().is_none());
        assert!(r.feed(json!({"type": "agent_start"})).is_err());
        // Recovers afterwards.
        assert_eq!(
            r.feed(json!({"type": "agent_end"})).unwrap(),
            Some(json!({"type": "agent_end"}))
        );
    }

    #[test]
    fn enforces_reassembly_limit() {
        let mut r = ChunkReassembler::new(64);
        let payload = json!({"big": "x".repeat(1000)});
        let chunks = split_frame(&payload, 4);
        assert!(r.feed(chunks[0].clone()).is_err());
    }

    #[test]
    fn rejects_bad_base64_and_bad_json() {
        let mut r = ChunkReassembler::default();
        let bad = json!({"type":"rpc_chunk","chunkId":"x","index":0,"count":1,"byteLength":4,"data":"!!!"});
        assert!(r.feed(bad).is_err());

        // Valid base64, invalid JSON payload.
        let mut r = ChunkReassembler::default();
        let not_json = chunk("x", 0, 1, 5, "nope!");
        assert!(r.feed(not_json).is_err());
    }

    #[test]
    fn rejects_byte_length_mismatch() {
        let mut r = ChunkReassembler::default();
        // Declares 4 bytes, delivers 2.
        let c = chunk("x", 0, 1, 4, "{}");
        assert!(r.feed(c).is_err());
    }

    #[test]
    fn rejects_unbounded_chunk_count() {
        let mut r = ChunkReassembler::default();
        // Declares byte_length 4 but count 1000.
        let c = chunk("x", 0, 1000, 4, "x");
        assert!(r.feed(c).is_err());

        // Declares count exceeding max_reassembled.
        let mut r = ChunkReassembler::new(10);
        let c = chunk("y", 0, 20, 10, "y");
        assert!(r.feed(c).is_err());
    }

    #[test]
    fn caps_negotiated_max_reassembled_at_ceiling() {
        let mut r = ChunkReassembler::new(MAX_REASSEMBLED_CEILING.saturating_mul(4));
        assert_eq!(r.max_reassembled(), MAX_REASSEMBLED_CEILING);

        r.set_max_reassembled(usize::MAX);
        assert_eq!(r.max_reassembled(), MAX_REASSEMBLED_CEILING);

        r.set_max_reassembled(0);
        assert_eq!(r.max_reassembled(), MAX_REASSEMBLED_CEILING);

        r.set_max_reassembled(1024);
        assert_eq!(r.max_reassembled(), 1024);
    }

    #[test]
    fn reset_clears_in_progress_sequence() {
        let mut r = ChunkReassembler::default();
        let payload = json!({"a": "b".repeat(100)});
        let chunks = split_frame(&payload, 3);
        assert!(r.feed(chunks[0].clone()).unwrap().is_none());
        r.reset();
        assert_eq!(
            r.feed(json!({"type": "agent_end"})).unwrap(),
            Some(json!({"type": "agent_end"}))
        );
    }
}
