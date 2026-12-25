//! Dates as documents print them. The model rewrites a printed `23.12.2026`
//! as `2026-12-23` and sometimes slips while reordering it, so code reads the
//! printed form itself and checks that a date the model gave is on the page.
//!
//! Read are numeric dates (`23.12.2026`, `12/31/2026`, `2026-12-23`,
//! `15.01.90`) and dates with the month in words (`23 декабря 2026 г.`,
//! `«06» января 2026`, `15 JAN/ЯНВ 90`, `December 23, 2026`).

use chrono::{Datelike, NaiveDate};

use crate::matching;

/// Starts of month names after [`matching::normalize`] (Cyrillic is
/// transliterated, diacritics are gone), for the languages paperjam ships OCR
/// packs for that use these scripts.
const MONTHS: [&[&str]; 12] = [
    &["jan", "ian", "yan", "ene", "genn", "sich", "stycz"],
    &["feb", "fev", "lut", "lyut"],
    &["mar", "berez"],
    &["apr", "avr", "abr", "kwie", "kvit"],
    &["may", "mai", "maj", "mag", "trav"],
    &["jun", "iun", "iyun", "juin", "giu", "czerw", "cherv"],
    &["jul", "iul", "iyul", "juil", "lug", "lip"],
    &["aug", "avg", "ago", "aou", "sierp", "serp"],
    &["sep", "sen", "set", "wrzes", "veres"],
    &["oct", "okt", "ott", "out", "pazdz", "zhovt"],
    &["nov", "noi", "noy", "listop"],
    &["dec", "dek", "dez", "dic", "grud"],
];

/// What follows a day number: "23rd", "6-го", "1er".
const DAY_SUFFIXES: [&str; 7] = ["st", "nd", "rd", "th", "er", "go", "ogo"];

/// Small words between the parts of a date: "23 de diciembre de 2026".
const CONNECTORS: [&str; 4] = ["de", "del", "of", "d"];

const YEARS: std::ops::RangeInclusive<i32> = 1800..=2200;

#[derive(Debug)]
enum Kind {
    Number,
    /// Lower case, transliterated.
    Word(String),
    Symbol(char),
}

#[derive(Debug)]
struct Token {
    kind: Kind,
    start: usize,
    end: usize,
    space_before: bool,
    newline_before: bool,
}

fn tokenize(text: &str) -> Vec<Token> {
    let mut out: Vec<Token> = Vec::new();
    let (mut space_before, mut newline_before) = (false, false);
    let mut chars = text.char_indices().peekable();
    while let Some((start, c)) = chars.next() {
        if c.is_whitespace() {
            space_before = true;
            newline_before |= c == '\n';
            continue;
        }
        let mut end = start + c.len_utf8();
        let mut take_while = |same: fn(char) -> bool| {
            while let Some(&(at, next)) = chars.peek() {
                if !same(next) {
                    break;
                }
                end = at + next.len_utf8();
                chars.next();
            }
            end
        };
        let (kind, end) = if c.is_ascii_digit() {
            (Kind::Number, take_while(|c| c.is_ascii_digit()))
        } else if c.is_alphabetic() {
            let end = take_while(char::is_alphabetic);
            (Kind::Word(matching::normalize(&text[start..end])), end)
        } else {
            (Kind::Symbol(c), end)
        };
        out.push(Token {
            kind,
            start,
            end,
            space_before,
            newline_before,
        });
        (space_before, newline_before) = (false, false);
    }
    out
}

fn month_of(word: &str) -> Option<u32> {
    let index = MONTHS
        .iter()
        .position(|starts| starts.iter().any(|s| word.starts_with(s)))?;
    u32::try_from(index + 1).ok()
}

/// One date found in a text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrintedDate {
    /// Byte range of the date in the text.
    pub start: usize,
    pub end: usize,
    /// Printed year first (`2026-12-23`).
    pub iso: bool,
    day: u32,
    /// `None` when the month is a word [`MONTHS`] does not know.
    month: Option<u32>,
    year: i32,
    /// The year is printed with two digits, so the century is open.
    short_year: bool,
    /// Day and month can be read either way (`03/04/2026`).
    swappable: bool,
}

impl PrintedDate {
    /// Every day the printed form can mean; empty when the month is a word
    /// nobody taught us.
    fn candidates(&self) -> Vec<NaiveDate> {
        let Some(month) = self.month else {
            return Vec::new();
        };
        let years = if self.short_year {
            vec![1900 + self.year, 2000 + self.year]
        } else {
            vec![self.year]
        };
        let mut out = Vec::new();
        for year in years {
            out.extend(NaiveDate::from_ymd_opt(year, month, self.day));
            if self.swappable {
                out.extend(NaiveDate::from_ymd_opt(year, self.day, month));
            }
        }
        out
    }

    /// The day it means, when it can mean only one.
    pub fn exact(&self) -> Option<NaiveDate> {
        match self.candidates()[..] {
            [date] => Some(date),
            _ => None,
        }
    }

    pub fn matches(&self, date: NaiveDate) -> bool {
        match self.month {
            Some(_) => self.candidates().contains(&date),
            None => self.day == date.day() && self.year == date.year(),
        }
    }

    /// Whether `date` is this one with a single part wrong: the day, the
    /// month or the year.
    fn near(&self, date: NaiveDate) -> bool {
        self.candidates().iter().any(|c| {
            let same = [
                c.day() == date.day(),
                c.month() == date.month(),
                c.year() == date.year(),
            ];
            same.iter().filter(|s| **s).count() == 2
        })
    }
}

/// The dates printed in `text`, in order.
pub fn find(text: &str) -> Vec<PrintedDate> {
    let tokens = tokenize(text);
    let scan = Scan { text, tokens };
    let mut out = Vec::new();
    let mut i = 0;
    while i < scan.tokens.len() {
        let found = scan
            .numeric(i)
            .or_else(|| scan.spaced(i))
            .or_else(|| scan.day_first(i))
            .or_else(|| scan.month_first(i));
        match found {
            Some((date, next)) => {
                out.push(date);
                i = next;
            }
            None => i += 1,
        }
    }
    out
}

/// Whether one of `dates` is `date`.
pub fn is_printed(date: NaiveDate, dates: &[PrintedDate]) -> bool {
    dates.iter().any(|p| p.matches(date))
}

/// Whether one of `dates` is `date` with a single part wrong.
pub fn is_near_miss(date: NaiveDate, dates: &[PrintedDate]) -> bool {
    dates.iter().any(|p| p.near(date))
}

/// The day a field holds, given the model's own `YYYY-MM-DD` reading and the
/// date it copied as printed. The copy wins when it is on the page and can
/// mean only one day; the model's reading settles the rest (`03/04/2026`, a
/// month in a language [`MONTHS`] does not have).
pub fn resolve(model: NaiveDate, printed: &str, page: &[PrintedDate]) -> NaiveDate {
    match &find(printed)[..] {
        [copied] => copied
            .exact()
            .filter(|date| is_printed(*date, page))
            .unwrap_or(model),
        _ => model,
    }
}

/// `value` when every date in it is printed in `source`, `None` otherwise. A
/// date the model turned into `YYYY-MM-DD` anyway is put back as printed.
pub fn as_printed(value: &str, source: &str, printed: &[PrintedDate]) -> Option<String> {
    let mut out = String::with_capacity(value.len());
    let mut copied = 0;
    for date in find(value) {
        let candidates = date.candidates();
        if candidates.is_empty() {
            // Not surely a date ("12 clinics 2026").
            continue;
        }
        let original = printed
            .iter()
            .filter(|p| candidates.iter().any(|c| p.matches(*c)))
            .min_by_key(|p| p.iso != date.iso)?;
        if date.iso && !original.iso {
            out.push_str(&value[copied..date.start]);
            out.push_str(&source[original.start..original.end]);
            copied = date.end;
        }
    }
    out.push_str(&value[copied..]);
    Some(out)
}

struct Scan<'a> {
    text: &'a str,
    tokens: Vec<Token>,
}

impl Scan<'_> {
    fn symbol(&self, i: usize) -> Option<char> {
        match self.tokens.get(i)?.kind {
            Kind::Symbol(c) => Some(c),
            _ => None,
        }
    }

    fn word(&self, i: usize) -> Option<&str> {
        match &self.tokens.get(i)?.kind {
            Kind::Word(w) => Some(w),
            _ => None,
        }
    }

    /// The digits at `i`, when there are as many as one of `lengths`.
    fn number(&self, i: usize, lengths: &[usize]) -> Option<(u32, usize)> {
        let token = self.tokens.get(i)?;
        let digits = &self.text[token.start..token.end];
        (matches!(token.kind, Kind::Number) && lengths.contains(&digits.len()))
            .then(|| digits.parse().ok().map(|n| (n, digits.len())))?
    }

    fn is_number(&self, i: usize) -> bool {
        matches!(self.tokens.get(i), Some(t) if matches!(t.kind, Kind::Number))
    }

    /// A printed date from its parts, `None` for impossible ones.
    fn date(
        &self,
        (first, last): (usize, usize),
        day: u32,
        month: Option<u32>,
        (year, digits): (u32, usize),
    ) -> Option<PrintedDate> {
        let year = i32::try_from(year).ok()?;
        let short_year = digits == 2;
        let possible = (1..=31).contains(&day)
            && month.is_none_or(|m| (1..=12).contains(&m))
            && (short_year || YEARS.contains(&year));
        possible.then(|| PrintedDate {
            start: self.tokens[first].start,
            end: self.tokens[last].end,
            iso: false,
            day,
            month,
            year,
            short_year,
            swappable: false,
        })
    }

    /// `23.12.2026`, `12/31/2026`, `2026-12-23`, `23. 12. 2026`.
    fn numeric(&self, i: usize) -> Option<(PrintedDate, usize)> {
        let separator = self.symbol(i + 1)?;
        if !matches!(separator, '.' | '/' | '-') || self.symbol(i + 3)? != separator {
            return None;
        }
        // Part of a longer number: a phone, a version, a code.
        let glued = |symbol: usize, number: usize| {
            self.symbol(symbol)
                .is_some_and(|c| matches!(c, '.' | '/' | '-'))
                && !self.tokens[symbol].space_before
                && self.is_number(number)
        };
        if (i >= 2 && glued(i - 1, i - 2) && !self.tokens[i].space_before)
            || (glued(i + 5, i + 6) && !self.tokens[i + 6].space_before)
            || self.tokens[i + 1..=i + 4].iter().any(|t| t.newline_before)
        {
            return None;
        }
        let (first, first_len) = self.number(i, &[1, 2, 4])?;
        let (second, _) = self.number(i + 2, &[1, 2])?;
        let span = (i, i + 4);
        let date = if first_len == 4 {
            let (day, _) = self.number(i + 4, &[1, 2])?;
            let date = self.date(span, day, Some(second), (first, first_len))?;
            PrintedDate { iso: true, ..date }
        } else {
            let year = self.number(i + 4, &[2, 4])?;
            if second > 12 {
                // Month first, the only way it can be a date.
                self.date(span, second, Some(first), year)?
            } else {
                let date = self.date(span, first, Some(second), year)?;
                // Dots are day first everywhere; slashes and dashes are not.
                let swappable = separator != '.' && first <= 12 && first != second;
                PrintedDate { swappable, ..date }
            }
        };
        Some((date, i + 5))
    }

    /// `23 12 2026`, as forms with a box per part print it.
    fn spaced(&self, i: usize) -> Option<(PrintedDate, usize)> {
        if i > 0 && self.is_number(i - 1) && !self.tokens[i].newline_before {
            return None;
        }
        let (day, _) = self.number(i, &[2])?;
        let (month, _) = self.number(i + 1, &[2])?;
        let year = self.number(i + 2, &[4])?;
        if self.tokens[i + 1].newline_before || self.tokens[i + 2].newline_before {
            return None;
        }
        Some((self.date((i, i + 2), day, Some(month), year)?, i + 3))
    }

    fn skip_symbols(&self, mut i: usize, symbols: &[char]) -> usize {
        while self.symbol(i).is_some_and(|c| symbols.contains(&c)) {
            i += 1;
        }
        i
    }

    fn skip_words(&self, mut i: usize, words: &[&str]) -> usize {
        while self.word(i).is_some_and(|w| words.contains(&w)) {
            i += 1;
        }
        i
    }

    fn skip_day_suffix(&self, i: usize) -> usize {
        let word = self.skip_symbols(i, &['-']);
        let after = self.skip_words(word, &DAY_SUFFIXES);
        if after > word { after } else { i }
    }

    /// `23 декабря 2026`, `«06» января 2026`, `15 JAN/ЯНВ 90`.
    fn day_first(&self, i: usize) -> Option<(PrintedDate, usize)> {
        const CLOSING: [char; 7] = ['»', '"', '”', '“', '’', '\'', '.'];
        let (day, _) = self.number(i, &[1, 2])?;
        let mut at = self.skip_day_suffix(i + 1);
        at = self.skip_symbols(at, &CLOSING);
        at = self.skip_words(at, &CONNECTORS);
        let word = self.word(at).filter(|w| w.chars().count() >= 3)?;
        let mut month = month_of(word);
        at = self.skip_symbols(at + 1, &['.']);
        while self.symbol(at) == Some('/')
            && let Some(translated) = self.word(at + 1)
        {
            month = month.or_else(|| month_of(translated));
            at = self.skip_symbols(at + 2, &['.']);
        }
        at = self.skip_symbols(at, &[',', '\'', '’']);
        at = self.skip_words(at, &CONNECTORS);
        let (year, digits) = self.number(at, &[2, 4])?;
        if digits == 4 {
            return Some((self.date((i, at), day, month, (year, digits))?, at + 1));
        }
        // Two digits after a word that is no month are a count, not a year.
        month?;
        // A form prints the century and leaves the rest to the pen: "20 26 г."
        if matches!(year, 19 | 20)
            && let Some((rest, _)) = self.number(at + 1, &[2])
            && !self.tokens[at + 1].newline_before
        {
            let year = (year * 100 + rest, 4);
            return Some((self.date((i, at + 1), day, month, year)?, at + 2));
        }
        Some((self.date((i, at), day, month, (year, digits))?, at + 1))
    }

    /// `December 23, 2026`, `Dec. 23rd 2026`.
    fn month_first(&self, i: usize) -> Option<(PrintedDate, usize)> {
        let month = month_of(self.word(i)?)?;
        let at = self.skip_symbols(i + 1, &['.']);
        let (day, _) = self.number(at, &[1, 2])?;
        let at = self.skip_symbols(self.skip_day_suffix(at + 1), &[',']);
        let year = self.number(at, &[4])?;
        Some((self.date((i, at), day, Some(month), year)?, at + 1))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn day(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    /// The only date in `text`, as the one day it can mean.
    fn exact(text: &str) -> Option<NaiveDate> {
        match &find(text)[..] {
            [date] => date.exact(),
            _ => None,
        }
    }

    #[test]
    fn printed_forms_are_read() {
        for text in [
            "23.12.2026",
            "Din / From AB00000000001 23.12.2026 17:24",
            "23. 12. 2026",
            "23/12/2026",
            "12/23/2026",
            "23-12-2026",
            "2026-12-23 17:24",
            "23 12 2026",
            "23 декабря 2026 г.",
            "«23» декабря 2026 года",
            "23 декабря\n2026 года",
            "23-го декабря 20 26 г.",
            "23 DEC/ДЕК 2026",
            "23 Dec 2026.",
            "23rd of December 2026",
            "December 23, 2026",
            "Dec. 23rd, 2026",
            "23 decembrie 2026",
            "23. Dezember 2026",
            "23 de diciembre de 2026",
            "23 grudnia 2026",
            "23 décembre 2026",
        ] {
            assert_eq!(exact(text), Some(day("2026-12-23")), "{text}");
        }
    }

    #[test]
    fn russian_months_are_all_known() {
        let months = [
            "января",
            "февраля",
            "марта",
            "апреля",
            "мая",
            "июня",
            "июля",
            "августа",
            "сентября",
            "октября",
            "ноября",
            "декабря",
        ];
        for (i, month) in months.iter().enumerate() {
            let expected = NaiveDate::from_ymd_opt(2026, u32::try_from(i).unwrap() + 1, 5);
            assert_eq!(exact(&format!("5 {month} 2026")), expected, "{month}");
        }
    }

    #[test]
    fn numbers_that_are_no_dates_are_left_alone() {
        for text in [
            "+7 999-123-45-67",
            "1.23.12.2026.4",
            "203.0.113.12",
            "45.13.2026",
            "стр. 3 из 12",
            "5 pages 20",
            "1 250.00 EUR",
        ] {
            assert_eq!(find(text), vec![], "{text}");
        }
    }

    #[test]
    fn a_date_that_reads_two_ways_matches_both_and_is_not_exact() {
        let found = find("03/04/2026");
        assert_eq!(found[0].exact(), None);
        assert!(is_printed(day("2026-04-03"), &found));
        assert!(is_printed(day("2026-03-04"), &found));
        assert!(!is_printed(day("2026-04-04"), &found));
        // Dots are day first.
        assert_eq!(exact("03.04.2026"), Some(day("2026-04-03")));
    }

    #[test]
    fn a_two_digit_year_matches_either_century() {
        let found = find("15 JAN/ЯНВ 90");
        assert!(is_printed(day("1990-01-15"), &found));
        assert!(!is_printed(day("1991-01-15"), &found));
    }

    #[test]
    fn an_unknown_month_word_matches_by_day_and_year() {
        let found = find("23 joulukuuta 2026");
        assert!(is_printed(day("2026-12-23"), &found));
        assert!(!is_printed(day("2023-12-23"), &found));
        assert!(!is_near_miss(day("2023-12-23"), &found));
    }

    #[test]
    fn a_near_miss_has_one_part_wrong() {
        let found = find("23.12.2026");
        assert!(is_near_miss(day("2023-12-23"), &found));
        assert!(is_near_miss(day("2026-12-28"), &found));
        assert!(!is_near_miss(day("2026-12-23"), &found));
        assert!(!is_near_miss(day("2023-11-23"), &found));
    }

    #[test]
    fn the_printed_copy_corrects_the_models_reading() {
        let page = find("Din / From 23.12.2026 17:24, valid 03/04/2027");
        let slip = day("2023-12-23");
        assert_eq!(resolve(slip, "23.12.2026", &page), day("2026-12-23"));
        // A copy the page does not print, or none, changes nothing.
        assert_eq!(resolve(slip, "24.12.2026", &page), slip);
        assert_eq!(resolve(slip, "", &page), slip);
        // The model settles what can be read two ways.
        let model = day("2027-03-04");
        assert_eq!(resolve(model, "03/04/2027", &page), model);
    }

    #[test]
    fn a_fact_keeps_the_printed_date_or_is_refused() {
        let source = "Generated 23.12.2026 17:24, signed 5 мая 2026 г.";
        let printed = find(source);
        let fact = |value: &str| as_printed(value, source, &printed);
        assert_eq!(
            fact("23.12.2026 17:24").as_deref(),
            Some("23.12.2026 17:24")
        );
        assert_eq!(
            fact("2026-12-23 17:24").as_deref(),
            Some("23.12.2026 17:24")
        );
        assert_eq!(fact("2026-05-05").as_deref(), Some("5 мая 2026"));
        assert_eq!(fact("2023-12-23 17:24"), None);
        assert_eq!(fact("no date here").as_deref(), Some("no date here"));
    }
}
