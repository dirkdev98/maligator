//! The locale data the driver linked into the executable, as ICU4X data providers.
//!
//! A program carries only the services and languages it selected, so the archive holds no
//! locale data of its own: `mal_intl_data` is the driver's table over the files of the
//! runtime pack, whose blobs ICU4X reads in place.

use crate::intl_data_markers::intl_data_groups;
use alloc::string::{String, ToString};
use alloc::{boxed::Box, vec::Vec};
use core::marker::PhantomData;
use icu_locale::fallback::provider::LocaleLikelySubtagsLanguageV1;
use icu_locale::fallback::LocaleFallbacker;
use icu_locale::provider::LocaleScriptDirectionV1;
use icu_locale::{LocaleCanonicalizer, LocaleExpander};
use icu_provider::buf::{AsDeserializingBufferProvider, BufferMarker};
use icu_provider::marker::NeverMarker;
use icu_provider::prelude::*;
use icu_provider_blob::BlobDataProvider;
use once_cell::race::OnceBox;

macro_rules! define_groups {
    ($($group:ident $name:literal [$($service:ident),* $(,)?] { $($marker:path,)* })*) => {
        /// The groups in the order of the runtime pack's index, whose files the driver
        /// labels with a group's position.
        #[repr(u32)]
        #[allow(dead_code)]
        #[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
        pub(crate) enum Group { $($group),* }

        #[allow(dead_code)]
        mod group { $(pub(crate) struct $group;)* }

        $(const _: () = {
            impl DataGroup for group::$group {
                const GROUP: Group = Group::$group;
            }
            $(impl ReadBy<service::$service> for group::$group {})*
            $(impl LinkedMarker for $marker {
                type Group = group::$group;
            })*
        };)*
    };
}
intl_data_groups!(define_groups);

pub(crate) trait DataGroup {
    const GROUP: Group;
}

/// Implemented for the groups whose files the driver links with a service.
#[diagnostic::on_unimplemented(message = "`{Service}` does not link the data of `{Self}`")]
pub(crate) trait ReadBy<Service> {}

/// A marker that `intl_data_groups!` lists, so that the pack has data for it.
pub(crate) trait LinkedMarker: DataMarker {
    type Group: DataGroup;
}

/// The services of `intl_data_groups!`. `Locale` is what every one of them needs.
#[allow(dead_code)]
pub(crate) mod service {
    pub(crate) struct Locale;
    pub(crate) struct Collator;
    pub(crate) struct NumberFormat;
    pub(crate) struct DateTimeFormat;
    pub(crate) struct PluralRules;
    pub(crate) struct ListFormat;
    pub(crate) struct Segmenter;
    pub(crate) struct DisplayNames;
    pub(crate) struct RelativeTimeFormat;
    pub(crate) struct DurationFormat;
}

/// The provider of one service, which has only the markers that the service links.
pub(crate) struct Linked<Service>(PhantomData<Service>);

impl<Service> Linked<Service> {
    pub(crate) const fn new() -> Self {
        Self(PhantomData)
    }
}

impl<Service> Linked<Service> {
    /// The data of `M` as that of `T`, so that markers with one data struct, such as the
    /// month names of each calendar, share the code that reads them.
    pub(crate) fn load_as<M, T>(&self, request: DataRequest) -> Result<DataPayload<T>, DataError>
    where
        M: LinkedMarker,
        M::Group: ReadBy<Service>,
        T: DynamicDataMarker<DataStruct = M::DataStruct>,
        for<'de> <T::DataStruct as yoke::Yokeable<'de>>::Output: serde::Deserialize<'de>,
    {
        load_dynamic(<M::Group as DataGroup>::GROUP, M::INFO, request)
    }

    /// The data of `M` for a locale and for every one it falls back to that has some.
    pub(crate) fn load_chain<M>(
        &self,
        attributes: &DataMarkerAttributes,
        locale: DataLocale,
    ) -> Result<Vec<DataPayload<M>>, DataError>
    where
        M: LinkedMarker,
        M::Group: ReadBy<Service>,
        for<'de> <M::DataStruct as yoke::Yokeable<'de>>::Output: serde::Deserialize<'de>,
    {
        let mut payloads = Vec::new();
        let mut locale = locale;
        loop {
            let mut request = DataRequest::default();
            request.id =
                DataIdentifierBorrowed::for_marker_attributes_and_locale(attributes, &locale);
            request.metadata.silent = true;
            let response: DataResponse<M> = match self.load(request) {
                Err(error) if error.kind == DataErrorKind::IdentifierNotFound => break,
                response => response?,
            };
            // Absent when the data is that of the locale itself.
            let found = response.metadata.locale.unwrap_or(locale);
            payloads.push(response.payload);
            if found.is_unknown() {
                break;
            }
            let mut chain =
                locale_data().fallbacker.for_config(M::INFO.fallback_config).fallback_for(found);
            chain.step();
            locale = chain.take();
        }
        Ok(payloads)
    }
}

fn load_dynamic<T: DynamicDataMarker>(
    group: Group,
    marker: DataMarkerInfo,
    request: DataRequest,
) -> Result<DataPayload<T>, DataError>
where
    for<'de> <T::DataStruct as yoke::Yokeable<'de>>::Output: serde::Deserialize<'de>,
{
    let response: DataResponse<T> =
        GroupProvider(group).as_deserializing().load_data(marker, request)?;
    Ok(response.payload)
}

impl<Service, M: LinkedMarker> DataProvider<M> for Linked<Service>
where
    M::Group: ReadBy<Service>,
    for<'de> <M::DataStruct as yoke::Yokeable<'de>>::Output: serde::Deserialize<'de>,
{
    fn load(&self, request: DataRequest) -> Result<DataResponse<M>, DataError> {
        GroupProvider(<M::Group as DataGroup>::GROUP).as_deserializing().load(request)
    }
}

/// Bounds of ICU4X constructors name these for parts that a formatter leaves out.
impl<Service, T> DataProvider<NeverMarker<T>> for Linked<Service>
where
    for<'a> T: yoke::Yokeable<'a>,
    NeverMarker<T>: DataMarker,
{
    fn load(&self, request: DataRequest) -> Result<DataResponse<NeverMarker<T>>, DataError> {
        Err(DataErrorKind::MarkerNotFound.with_req(NeverMarker::<T>::INFO, request))
    }
}

/// Segmentation rules that a content locale selects. The runtime segments without one,
/// as ECMA-402 implementations do, and ICU4X has no data for the word rules.
macro_rules! never_asked {
    ($($marker:path),*) => {
        $(impl DataProvider<$marker> for Linked<service::Segmenter> {
            fn load(&self, request: DataRequest) -> Result<DataResponse<$marker>, DataError> {
                Err(DataErrorKind::IdentifierNotFound.with_req(<$marker>::INFO, request))
            }
        })*
    };
}
never_asked!(
    icu_segmenter::provider::SegmenterBreakSentenceOverrideV1,
    icu_segmenter::provider::SegmenterBreakWordOverrideV1
);

struct GroupProvider(Group);

impl DynamicDataProvider<BufferMarker> for GroupProvider {
    /// Looks the request up in the files of its language and, as ICU4X's compiled data
    /// does, in those of the locales it falls back to.
    fn load_data(
        &self,
        marker: DataMarkerInfo,
        request: DataRequest,
    ) -> Result<DataResponse<BufferMarker>, DataError> {
        let linked = linked();
        if let Some(response) = linked.find(self.0, marker, request)? {
            return Ok(response);
        }
        let not_found = || DataErrorKind::IdentifierNotFound.with_req(marker, request);
        if marker.is_singleton {
            return Err(not_found());
        }
        let mut chain = locale_data()
            .fallbacker
            .for_config(marker.fallback_config)
            .fallback_for(*request.id.locale);
        loop {
            let id = DataIdentifierBorrowed::for_marker_attributes_and_locale(
                request.id.marker_attributes,
                chain.get(),
            );
            if let Some(mut response) =
                linked.find(self.0, marker, DataRequest { id, ..request })?
            {
                response.metadata.locale = Some(chain.take());
                return Ok(response);
            }
            if chain.get().is_unknown() {
                return Err(not_found());
            }
            chain.step();
        }
    }
}

struct File {
    group: u32,
    /// Zero-padded, and `und` for data without a language.
    language: [u8; 8],
    bytes: &'static [u8],
    blob: OnceBox<BlobDataProvider>,
}

struct LinkedData {
    /// Sorted by group and language. A language can have several files in a group.
    files: Vec<File>,
    /// The locales the application selected, sorted.
    tags: Vec<&'static str>,
}

impl LinkedData {
    /// The table `intlDataTable` in `src/driver/intl-data.ts` lays out: the size of the
    /// whole, the number of files, the size of the tags, a row per file, the tags and
    /// then the files. A program without `Intl` has an empty one.
    fn parse(table: &'static [u8]) -> Self {
        let word = |at: usize| {
            u32::from_le_bytes(table[at..at + 4].try_into().expect("a table word")) as usize
        };
        let (count, tag_bytes) = (word(4), word(8));
        let files = (0..count)
            .map(|index| {
                let row = 12 + index * 20;
                let start = word(row + 12);
                File {
                    group: word(row) as u32,
                    language: table[row + 4..row + 12].try_into().expect("a language"),
                    bytes: &table[start..start + word(row + 16)],
                    blob: OnceBox::new(),
                }
            })
            .collect();
        let tags = &table[12 + count * 20..][..tag_bytes];
        let tags = core::str::from_utf8(tags).expect("locale tags").split_terminator('\0');
        Self { files, tags: tags.collect() }
    }

    fn find(
        &self,
        group: Group,
        marker: DataMarkerInfo,
        request: DataRequest,
    ) -> Result<Option<DataResponse<BufferMarker>>, DataError> {
        let mut language = [0; 8];
        let name = request.id.locale.language;
        language[..name.as_str().len()].copy_from_slice(name.as_str().as_bytes());
        let key = (group as u32, language);
        let start = self.files.partition_point(|file| (file.group, file.language) < key);
        for file in &self.files[start..] {
            if (file.group, file.language) != key {
                break;
            }
            let blob = file.blob.get_or_try_init(|| {
                BlobDataProvider::try_new_from_static_blob(file.bytes).map(Box::new)
            })?;
            match blob.load_data(marker, request) {
                Ok(response) => return Ok(Some(response)),
                Err(DataError {
                    kind: DataErrorKind::IdentifierNotFound | DataErrorKind::MarkerNotFound,
                    ..
                }) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(None)
    }
}

#[cfg(not(test))]
extern "C" {
    static mal_intl_data: [u8; 4];
}
/// The Rust tests link no driver output. `scripts/test-rust.ts` writes this table.
#[cfg(test)]
static TEST_TABLE: &[u8] = include_bytes!(env!("MAL_INTL_DATA_TABLE"));

fn linked() -> &'static LinkedData {
    static LINKED: OnceBox<LinkedData> = OnceBox::new();
    LINKED.get_or_init(|| {
        #[cfg(test)]
        let table = TEST_TABLE;
        #[cfg(not(test))]
        // SAFETY: the driver, or else the archive's empty default, defines the symbol as
        // a constant whose first word is its size.
        let table = unsafe {
            let size = u32::from_le_bytes(mal_intl_data);
            core::slice::from_raw_parts((&raw const mal_intl_data).cast::<u8>(), size as usize)
        };
        Box::new(LinkedData::parse(table))
    })
}

/// What reads the locale data itself, prepared once: constructing any of these walks
/// likely-subtag and alias tables.
pub(crate) struct LocaleData {
    pub(crate) canonicalizer: LocaleCanonicalizer,
    pub(crate) expander: LocaleExpander,
    pub(crate) fallbacker: LocaleFallbacker,
    pub(crate) likely_subtags: DataPayload<LocaleLikelySubtagsLanguageV1>,
    pub(crate) directions: DataPayload<LocaleScriptDirectionV1>,
}

impl LocaleData {
    fn load() -> Result<Self, DataError> {
        let provider = Linked::<service::Locale>::new();
        Ok(Self {
            canonicalizer: LocaleCanonicalizer::try_new_extended_unstable(&provider)?,
            expander: LocaleExpander::try_new_extended_unstable(&provider)?,
            fallbacker: LocaleFallbacker::try_new_unstable(&provider)?,
            likely_subtags: provider.load(Default::default())?.payload,
            directions: provider.load(Default::default())?.payload,
        })
    }
}

pub(crate) fn locale_data() -> &'static LocaleData {
    static LOCALE_DATA: OnceBox<LocaleData> = OnceBox::new();
    LOCALE_DATA.get_or_init(|| {
        Box::new(LocaleData::load().expect("the driver links the locale data with Intl"))
    })
}

/// ECMA-402's BestAvailableLocale: the longest prefix of a canonical language tag that
/// the application selected.
pub(crate) fn best_available_locale(tag: &str) -> Option<&'static str> {
    let tags = &linked().tags;
    let mut candidate = tag;
    loop {
        if let Ok(index) = tags.binary_search(&candidate) {
            return Some(tags[index]);
        }
        let mut end = candidate.rfind('-')?;
        if end >= 2 && candidate.as_bytes()[end - 2] == b'-' {
            end -= 2;
        }
        candidate = &candidate[..end];
    }
}

/// The application's locale for a canonical tag, with the extensions of that tag.
pub(crate) fn available_locale(tag: &str) -> Option<String> {
    let singleton = tag.split('-').scan(0, |end, subtag| {
        let start = *end;
        *end += subtag.len() + 1;
        Some((start, subtag))
    });
    let extensions = singleton
        .filter(|(start, subtag)| *start > 0 && subtag.len() == 1)
        .map(|(start, _)| start - 1)
        .next()
        .unwrap_or(tag.len());
    let (base, extensions) = tag.split_at(extensions);
    best_available_locale(base).map(|locale| locale.to_string() + extensions)
}
