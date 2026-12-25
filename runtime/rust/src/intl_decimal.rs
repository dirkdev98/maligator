use crate::intl_data::{service, Linked};
use alloc::{borrow::ToOwned, boxed::Box};
use core::cell::RefCell;
use icu_decimal::provider::{DecimalDigitsV1, DecimalSymbolsV1};
use icu_provider::prelude::*;

/// A service's data, which remembers the numbering system whose digits ICU4X asked for:
/// the one it resolved, which its formatters do not tell.
pub(super) struct DecimalProvider<Service> {
    linked: Linked<Service>,
    pub numbering_system: RefCell<Option<Box<DataMarkerAttributes>>>,
}

impl<Service> DecimalProvider<Service> {
    pub(super) fn new() -> Self {
        Self { linked: Linked::new(), numbering_system: RefCell::new(None) }
    }
}

impl<Service, M: DataMarker> DataProvider<M> for DecimalProvider<Service>
where
    Linked<Service>: DataProvider<M>,
{
    fn load(&self, request: DataRequest) -> Result<DataResponse<M>, DataError> {
        let mut response = self.linked.load(request);
        if M::INFO == DecimalSymbolsV1::INFO
            && !request.id.marker_attributes.is_empty()
            && response.is_err()
        {
            // CLDR has no symbols of most systems, which then have those of `latn`.
            let mut latin = request;
            let system = DataMarkerAttributes::from_str_or_panic("latn");
            latin.id =
                DataIdentifierBorrowed::for_marker_attributes_and_locale(system, request.id.locale);
            response = self.linked.load(latin);
        }
        let response = response?;
        if M::INFO == DecimalDigitsV1::INFO {
            *self.numbering_system.borrow_mut() = Some(request.id.marker_attributes.to_owned());
        }
        Ok(response)
    }
}

pub(super) fn supports_digits(system: &str) -> bool {
    let Ok(attributes) = DataMarkerAttributes::try_from_str(system) else {
        return false;
    };
    let mut request = DataRequest::default();
    request.id = DataIdentifierBorrowed::for_marker_attributes(attributes);
    request.metadata.silent = true;
    // Every service with a numbering system links the same digits.
    let digits: Result<DataResponse<DecimalDigitsV1>, _> =
        Linked::<service::NumberFormat>::new().load(request);
    !system.is_empty() && digits.is_ok()
}
