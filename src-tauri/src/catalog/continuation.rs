//! OMP moves a contested writer to a sibling file. Only `continuationOf`
//! denotes that move; `parentSession` alone also describes intentional forks.
use super::{FileMap, Scanned};
use std::collections::{HashMap, HashSet};
use std::io::BufRead;
use std::sync::Arc;

#[derive(Default)]
pub(super) struct Continuations {
    /// Physical ids (excluding the root) to the stable Vecway session id.
    pub roots: HashMap<String, String>,
    /// An explicit --resume here could select another, divergent conversation.
    pub ambiguous: HashSet<String>,
}

fn carries_tip(parent: &Scanned, child: &Scanned) -> bool {
    let Some(tip) = parent.tail.conversation_tip.as_deref() else {
        return false;
    };
    if child.tail.conversation_tip.as_deref() == Some(tip) {
        return true;
    }
    // The child has advanced. Like upstream findSessionContinuation, require
    // the parent's last turn in the copy: both writers may have kept talking.
    #[derive(serde::Deserialize)]
    struct Entry<'a> {
        #[serde(rename = "type")]
        kind: &'a str,
        id: &'a str,
    }
    let Ok(file) = std::fs::File::open(&child.path) else {
        return false;
    };
    let mut reader = std::io::BufReader::new(file);
    let mut line = Vec::new();
    while matches!(reader.read_until(b'\n', &mut line), Ok(n) if n != 0) {
        if serde_json::from_slice::<Entry<'_>>(&line)
            .is_ok_and(|entry| entry.kind != "session" && entry.id == tip)
        {
            return true;
        }
        line.clear();
    }
    false
}

pub(super) fn project(root: &Scanned, leaf: &Scanned) -> Arc<Scanned> {
    let mut logical = leaf.clone();
    logical.head.id.clone_from(&root.head.id);
    logical.head.created_at.clone_from(&root.head.created_at);
    logical
        .head
        .parent_session
        .clone_from(&root.head.parent_session);
    logical
        .head
        .continuation_of
        .clone_from(&root.head.continuation_of);
    Arc::new(logical)
}

/// Keep physical scans intact for watcher invalidation and file ownership.
/// Only the by-id view is projected onto the terminal file of a linear chain.
pub(super) fn collapse(
    files: &FileMap,
    by_id: &mut HashMap<String, Arc<Scanned>>,
) -> Continuations {
    let mut links = Continuations::default();
    let mut next = HashMap::new();
    let mut duplicates = HashSet::new();
    if by_id.len() != files.len() {
        for s in files.values() {
            if by_id[&s.head.id].path != s.path {
                duplicates.insert(s.head.id.as_str());
            }
        }
    }
    for child in files.values() {
        let Some(id) = child.head.continuation_of.as_deref() else {
            continue;
        };
        let Some(parent) = by_id.get(id) else {
            continue;
        };
        if parent.path.parent() != child.path.parent() {
            continue;
        }
        if child.head.parent_session.as_deref() != Some(id)
            || child.head.cwd != parent.head.cwd
            || child.head.id == id
            || duplicates.contains(id)
            || duplicates.contains(child.head.id.as_str())
            || next.contains_key(id)
            || !carries_tip(parent, child)
        {
            links.ambiguous.insert(id.to_owned());
            continue;
        }
        next.insert(id, child);
    }
    next.retain(|id, _| !links.ambiguous.contains(*id));
    let children: HashSet<_> = next.values().map(|s| s.head.id.as_str()).collect();
    for root_id in next.keys().copied().filter(|id| !children.contains(id)) {
        let mut leaf = root_id;
        while !links.ambiguous.contains(leaf) {
            let Some(child) = next.get(leaf) else { break };
            leaf = &child.head.id;
            links.roots.insert(leaf.to_owned(), root_id.to_owned());
        }
        if leaf != root_id {
            let projected = project(&by_id[root_id], &by_id[leaf]);
            by_id.insert(root_id.to_owned(), projected);
            if links.ambiguous.contains(leaf) {
                links.ambiguous.insert(root_id.to_owned());
            }
        }
    }
    for id in links.roots.keys() {
        by_id.remove(id);
    }
    // Cycles have no root. Never let --resume choose an arbitrary member.
    for id in next.keys().copied() {
        if children.contains(id) && !links.roots.contains_key(id) {
            links.ambiguous.insert(id.to_owned());
        }
    }
    links
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{index_by_id, scan};

    struct Fixture(std::path::PathBuf);

    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("continuations-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&root).unwrap();
            Self(root)
        }

        fn add(
            &self,
            files: &mut FileMap,
            id: &str,
            parent: Option<&str>,
            moved: bool,
            turns: &[&str],
        ) {
            let path = self.0.join(format!("{id}.jsonl"));
            let mut body = serde_json::json!({
                "type":"session", "id":id, "cwd":"/project", "timestamp":id,
                "parentSession": parent, "continuationOf": parent.filter(|_| moved),
            })
            .to_string();
            for turn in turns {
                body.push_str(&format!("\n{{\"type\":\"message\",\"id\":\"{turn}\",\"message\":{{\"role\":\"assistant\"}}}}"));
            }
            body.push_str("\n{\"type\":\"custom\",\"customType\":\"session_activation\",\"id\":\"activation\"}\n");
            std::fs::write(&path, &body).unwrap();
            let s =
                scan::parse_file(&path, body.len() as u64, std::time::UNIX_EPOCH, None).unwrap();
            files.insert(path, Arc::new(s));
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn continuation_preserves_original_identity_and_fork_when_leaf_advances() {
        let fixture = Fixture::new();
        let mut files = FileMap::new();
        fixture.add(&mut files, "original", None, false, &["a"]);
        fixture.add(&mut files, "middle", Some("original"), true, &["a"]);
        fixture.add(&mut files, "latest", Some("middle"), true, &["a", "b"]);
        fixture.add(&mut files, "fork", Some("latest"), false, &["a", "b"]);
        let mut index = index_by_id(&files);
        let links = collapse(&files, &mut index);
        assert_eq!(index.len(), 2);
        assert!(index.contains_key("fork"));
        assert_eq!(links.roots["latest"], "original");
        let original = &index["original"];
        assert_eq!(original.path, fixture.0.join("latest.jsonl"));
        assert_eq!(original.head.id, "original");
        assert_eq!(original.head.created_at, "original");
        assert_eq!(original.tail.conversation_tip.as_deref(), Some("b"));
        assert!(original.head.parent_session.is_none());
    }

    #[test]
    fn continuation_never_combines_independent_turns_siblings_or_cycles() {
        let fixture = Fixture::new();
        let mut files = FileMap::new();
        fixture.add(&mut files, "a", None, false, &["shared", "original-only"]);
        fixture.add(&mut files, "b", Some("a"), true, &["shared", "child-only"]);
        fixture.add(&mut files, "c", Some("b"), true, &["child-only"]);
        fixture.add(&mut files, "d", Some("b"), true, &["child-only"]);
        fixture.add(&mut files, "e", Some("f"), true, &["same"]);
        fixture.add(&mut files, "f", Some("e"), true, &["same"]);
        let mut index = index_by_id(&files);
        let links = collapse(&files, &mut index);
        assert_eq!(index.len(), 6);
        assert!(links.roots.is_empty());
        for id in ["a", "b", "e", "f"] {
            assert!(links.ambiguous.contains(id));
        }
    }
}
