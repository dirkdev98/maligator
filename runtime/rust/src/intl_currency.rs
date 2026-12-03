use crate::intl_parts::Sink;
use core::fmt::{self, Write};
use fixed_decimal::{Decimal, Sign};
use icu_decimal::{provider::DecimalSymbolsV1, DecimalFormatterPreferences};
use icu_experimental::dimension::currency::CurrencyType;
use icu_experimental::dimension::provider::currency::{
    essentials::CurrencyEssentialsV1,
    extended::CurrencyExtendedDataV1,
    fractions::CurrencyFractionsV1,
    no_currency::CurrencyPatternsNoCurrencyV1,
    patterns::CurrencyPatternsDataV1,
    symbols::{CurrencyDecimalSymbolsV1, CurrencySymbolsV1},
};
use icu_experimental::provider::Baked;
use icu_pattern::{DoublePlaceholderKey, DoublePlaceholderPattern, PatternItem};
use icu_plurals::{PluralOperands, PluralRules};
use icu_provider::prelude::*;

pub(super) unsafe fn parse_code(code: *const u8) -> Option<CurrencyType> {
    let code = unsafe { code.cast::<[u8; 3]>().as_ref() }?;
    CurrencyType::try_from_utf8(code).ok()
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_currency_digits(code: *const u8) -> i32 {
    let Some(currency) = (unsafe { parse_code(code) }) else {
        return 2;
    };
    let fractions: DataResponse<CurrencyFractionsV1> = Baked
        .load(Default::default())
        .expect("baked currency fractions");
    i32::from(fractions.payload.get().resolve(currency).digits)
}

fn optional<M: DataMarker>(
    locale: &DataLocale,
    attributes: &DataMarkerAttributes,
) -> Result<Option<DataPayload<M>>, DataError>
where
    Baked: DataProvider<M>,
{
    let mut request = DataRequest::default();
    request.id = DataIdentifierBorrowed::for_marker_attributes_and_locale(attributes, locale);
    request.metadata.silent = true;
    Ok(Baked
        .load(request)
        .allow_identifier_not_found()?
        .map(|response| response.payload))
}

pub(super) fn decimal_symbols(
    request: DataRequest,
    currency: CurrencyType,
) -> Result<Option<DataPayload<DecimalSymbolsV1>>, DataError> {
    let mut buffer = Default::default();
    let attrs = CurrencyDecimalSymbolsV1::make_attributes(
        DecimalSymbolsV1::parse_attributes(request.id.marker_attributes),
        currency,
        &mut buffer,
    );
    Ok(optional::<CurrencyDecimalSymbolsV1>(request.id.locale, attrs)?.map(|p| p.cast()))
}

fn localized<M: DataMarker>(prefs: DecimalFormatterPreferences) -> Result<DataPayload<M>, DataError>
where
    Baked: DataProvider<M>,
{
    let locale = M::make_locale(prefs.locale_preferences);
    if let Some(id) = prefs.nu_id(&locale) {
        if let Some(payload) = optional(id.locale, id.marker_attributes)? {
            return Ok(payload);
        }
    }
    Ok(Baked
        .load(DataRequest {
            id: DataIdentifierBorrowed::for_locale(&locale),
            ..Default::default()
        })?
        .payload)
}

enum CurrencyData {
    Symbol(
        DataPayload<CurrencyEssentialsV1>,
        Option<DataPayload<CurrencySymbolsV1>>,
    ),
    Hidden(DataPayload<CurrencyPatternsNoCurrencyV1>),
    Name(
        DataPayload<CurrencyPatternsDataV1>,
        Option<DataPayload<CurrencyExtendedDataV1>>,
        PluralRules,
    ),
}

pub(super) struct CurrencyFormat {
    pub(super) code: [u8; 3],
    pub(super) display: i32,
    pub(super) accounting: bool,
    data: CurrencyData,
}

impl CurrencyFormat {
    pub(super) fn new(
        prefs: DecimalFormatterPreferences,
        currency: CurrencyType,
        display: i32,
        accounting: bool,
    ) -> Result<Self, DataError> {
        let locale = CurrencyEssentialsV1::make_locale(prefs.locale_preferences);
        let iso = currency.iso_code();
        let data = if display == 3 {
            let names = optional(
                &locale,
                DataMarkerAttributes::from_str_or_panic(iso.as_str()),
            )?;
            let patterns = Baked
                .load(DataRequest {
                    id: DataIdentifierBorrowed::for_locale(&locale),
                    ..Default::default()
                })?
                .payload;
            let mut plural_prefs = icu_plurals::PluralRulesPreferences::default();
            plural_prefs.locale_preferences = prefs.locale_preferences;
            let plurals = PluralRules::try_new_cardinal(plural_prefs)?;
            CurrencyData::Name(patterns, names, plurals)
        } else {
            let symbol = if display == 0 {
                None
            } else {
                let width = if display == 2 {
                    CurrencySymbolsV1::NARROW
                } else {
                    CurrencySymbolsV1::SHORT
                };
                optional::<CurrencySymbolsV1>(
                    &locale,
                    CurrencySymbolsV1::make_attributes(currency, width, &mut Default::default()),
                )?
            };
            if symbol.as_ref().is_some_and(|s| s.get().as_str().is_empty()) {
                CurrencyData::Hidden(localized(prefs)?)
            } else {
                CurrencyData::Symbol(localized(prefs)?, symbol)
            }
        };
        Ok(Self {
            code: *iso.all_bytes(),
            display,
            accounting,
            data,
        })
    }

    // ICU4X's currency formatter applies its own precision. Interpolate its data patterns
    // around the ECMA-402 rounded operand so fraction overrides and part boundaries survive.
    pub(super) fn write(
        &self,
        decimal: Option<&Decimal>,
        sign: Sign,
        affixes: (&str, &str, i32),
        sink: &mut Sink<'_>,
        numeric: impl Fn(&mut Sink<'_>) -> fmt::Result,
    ) -> fmt::Result {
        let code = core::str::from_utf8(&self.code).map_err(|_| fmt::Error)?;
        let (prefix, suffix, sign_kind) = affixes;
        let (positive, negative, label) = match &self.data {
            CurrencyData::Name(patterns, names, rules) => {
                let operands = decimal.map(PluralOperands::from);
                let pattern = operands.map_or_else(
                    || patterns.get().elements.get_default().1,
                    |op| patterns.get().get(op, rules),
                );
                let label = names.as_ref().map_or(code, |n| {
                    operands.map_or_else(
                        || n.get().elements.get_default().1,
                        |op| n.get().get(op, rules),
                    )
                });
                return write_pattern(pattern, label, sign, sink, |s| {
                    s.tagged(sign_kind, |s| s.write_str(prefix))?;
                    numeric(s)?;
                    s.tagged(sign_kind, |s| s.write_str(suffix))
                });
            }
            CurrencyData::Symbol(patterns, symbol) => {
                let data = patterns.get();
                let (leading, trailing, label) = symbol.as_ref().map_or((true, true, code), |s| {
                    let s = s.get();
                    (s.starts_with_letter(), s.ends_with_letter(), s.as_str())
                });
                let leading = leading && decimal.is_some();
                let trailing = trailing && decimal.is_some();
                if self.accounting {
                    (
                        data.get_positive_accounting(leading, trailing),
                        data.get_negative_accounting(leading, trailing),
                        label,
                    )
                } else {
                    (
                        data.get_positive(leading, trailing),
                        data.get_negative(leading, trailing),
                        label,
                    )
                }
            }
            CurrencyData::Hidden(patterns) => {
                let data = patterns.get();
                if self.accounting {
                    (
                        data.get_positive_accounting(),
                        data.get_negative_accounting(),
                        "",
                    )
                } else {
                    (data.get_positive(), data.get_negative(), "")
                }
            }
        };
        // A plus sign follows the explicit minus position. A parenthesized accounting
        // pattern has no sign position, so its positive form takes the usual plus affix.
        let explicit = negative.filter(|pattern| match sign {
            Sign::Negative => true,
            Sign::Positive => pattern
                .iter()
                .any(|item| matches!(item, PatternItem::Literal(s) if s.contains(['-', '−']))),
            _ => false,
        });
        if let Some(pattern) = explicit {
            return write_pattern(pattern, label, sign, sink, numeric);
        }
        sink.tagged(sign_kind, |s| s.write_str(prefix))?;
        write_pattern(positive, label, sign, sink, numeric)?;
        sink.tagged(sign_kind, |s| s.write_str(suffix))
    }
}

fn write_pattern(
    pattern: &DoublePlaceholderPattern,
    currency: &str,
    sign: Sign,
    sink: &mut Sink<'_>,
    numeric: impl Fn(&mut Sink<'_>) -> fmt::Result,
) -> fmt::Result {
    for item in pattern.iter() {
        match item {
            PatternItem::Placeholder(DoublePlaceholderKey::Place0) => numeric(sink)?,
            PatternItem::Placeholder(DoublePlaceholderKey::Place1) => {
                sink.tagged(24, |s| s.write_str(currency))?
            }
            PatternItem::Literal(literal) => {
                if let Some(index) = literal.find(['-', '−']) {
                    let (before, rest) = literal.split_at(index);
                    let minus = rest.chars().next().unwrap();
                    sink.write_str(before)?;
                    if sign == Sign::Positive {
                        sink.tagged(6, |s| s.write_char('+'))?;
                    } else {
                        sink.tagged(5, |s| s.write_char(minus))?;
                    }
                    sink.write_str(&rest[minus.len_utf8()..])?;
                } else {
                    sink.write_str(literal)?;
                }
            }
        }
    }
    Ok(())
}
