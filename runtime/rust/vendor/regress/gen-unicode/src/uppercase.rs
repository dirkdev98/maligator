use crate::{DeltaBlock, FoldPair, GenUnicode};
use std::collections::HashSet;

impl GenUnicode {
    /// The table of `Canonicalize` outside Unicode mode: a character stays as it is when
    /// its full uppercase mapping has several characters, or when a non-ASCII character
    /// would become an ASCII one.
    pub(crate) fn generate_uppercase(&mut self) {
        let mut fold_pairs = Vec::new();
        let expanding: HashSet<u32> = self
            .special_case_mappings
            .iter()
            .filter(|mapping| mapping.conditions.is_empty() && mapping.uppercase.len() > 1)
            .map(|mapping| mapping.codepoint.value())
            .collect();

        for data in &self.data {
            let Some(uppercase) = data.simple_uppercase_mapping else {
                continue;
            };
            let (orig, folded) = (data.codepoint.value(), uppercase.value());
            if expanding.contains(&orig) || (orig >= 0x80 && folded < 0x80) {
                continue;
            }
            fold_pairs.push(FoldPair { orig, folded });
        }

        let mut delta_blocks: Vec<DeltaBlock> = Vec::new();
        for fp in &fold_pairs {
            match delta_blocks.last_mut() {
                Some(ref mut db) if db.can_append(*fp) => db.append(*fp),
                _ => delta_blocks.push(DeltaBlock::create(*fp)),
            }
        }

        let mut lines = Vec::new();
        for db in &delta_blocks {
            lines.push(format!(
                "FoldRange::from({start:#04X}, {length}, {delta}, {modulo}),",
                start = db.first().orig,
                length = db.length(),
                delta = db.delta(),
                modulo = db.stride().unwrap_or(1),
            ));
        }

        self.scope.raw(format!(
            "pub(crate) const TO_UPPERCASE: [FoldRange; {}] = [\n    {}\n];",
            delta_blocks.len(),
            lines.join("\n    ")
        ));
    }
}
