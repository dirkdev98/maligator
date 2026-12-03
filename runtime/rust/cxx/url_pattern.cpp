#include "ada.h"
#include "mal_url_pattern.h"
#include <memory>

extern "C" {
void *mal_url_regex_compile(const char *, size_t, bool);
void mal_url_regex_free(void *);
bool mal_url_regex_match(void *, const char *, size_t, void *,
                         void (*)(void *, const char *, size_t));
}

namespace {
struct RegexProvider {
  using regex_type = std::shared_ptr<void>;
  static std::optional<regex_type> create_instance(std::string_view source, bool ignore_case) {
    auto *regex = mal_url_regex_compile(source.data(), source.size(), ignore_case);
    if (!regex) return std::nullopt;
    return regex_type(regex, mal_url_regex_free);
  }
  static bool regex_match(std::string_view input, const regex_type &regex) {
    return mal_url_regex_match(regex.get(), input.data(), input.size(), nullptr, nullptr);
  }
  using Captures = std::vector<std::optional<std::string>>;
  static std::optional<Captures> regex_search(std::string_view input, const regex_type &regex) {
    Captures captures;
    auto append = [](void *out, const char *data, size_t length) {
      auto &values = *static_cast<Captures *>(out);
      if (data) values.emplace_back(std::in_place, data, length);
      else values.emplace_back(std::nullopt);
    };
    if (!mal_url_regex_match(regex.get(), input.data(), input.size(), &captures, append))
      return std::nullopt;
    return captures;
  }
};

using Pattern = ada::url_pattern<RegexProvider>;
using Result = ada::url_pattern_result;
using Init = ada::url_pattern_init;
using Component = ada::url_pattern_component<RegexProvider>;
constexpr std::optional<std::string> Init::*fields[] = {
  &Init::base_url, &Init::hash, &Init::hostname, &Init::password, &Init::pathname,
  &Init::port, &Init::protocol, &Init::search, &Init::username
};
constexpr Component Pattern::*components[] = {
  nullptr, &Pattern::hash_component, &Pattern::hostname_component,
  &Pattern::password_component, &Pattern::pathname_component, &Pattern::port_component,
  &Pattern::protocol_component, &Pattern::search_component, &Pattern::username_component
};
constexpr ada::url_pattern_component_result Result::*results[] = {
  nullptr, &Result::hash, &Result::hostname, &Result::password, &Result::pathname,
  &Result::port, &Result::protocol, &Result::search, &Result::username
};

MalUrlPatternString borrow(const std::string &text) { return {text.data(), text.size()}; }

ada::url_pattern_input input_value(const MalUrlPatternInput &input) {
  if (input.string.data) return std::string_view(input.string.data, input.string.len);
  Init init;
  for (int i = 0; i < MAL_PATTERN_FIELDS; ++i) {
    const auto &s = input.fields[i];
    if (s.data) (init.*fields[i]).emplace(s.data, s.len);
  }
  return init;
}

std::optional<std::string_view> base_url(const MalUrlPatternInput &input) {
  if (!input.base.data) return std::nullopt;
  return std::string_view(input.base.data, input.base.len);
}
}

void *mal_url_pattern_compile(const MalUrlPatternInput *input, bool ignore_case) {
  auto base = base_url(*input);
  ada::url_pattern_options options{.ignore_case = ignore_case};
  auto pattern = ada::parse_url_pattern<RegexProvider>(input_value(*input), base ? &*base : nullptr, &options);
  return pattern ? new Pattern(std::move(*pattern)) : nullptr;
}
void mal_url_pattern_free(void *pattern) { delete static_cast<Pattern *>(pattern); }
MalUrlPatternString mal_url_pattern_component(void *pattern, int field) {
  return borrow((static_cast<Pattern *>(pattern)->*components[field]).pattern);
}
bool mal_url_pattern_has_groups(void *pattern) { return static_cast<Pattern *>(pattern)->has_regexp_groups(); }
int mal_url_pattern_match(void *handle, const MalUrlPatternInput *input, void **out) {
  auto &pattern = *static_cast<Pattern *>(handle);
  auto base = base_url(*input);
  auto value = input_value(*input);
  if (!out) {
    auto matched = pattern.test(value, base ? &*base : nullptr);
    return matched ? int(*matched) : -1;
  }
  auto matched = pattern.exec(value, base ? &*base : nullptr);
  if (!matched) return -1;
  if (!*matched) return 0;
  *out = new Result(std::move(**matched));
  return 1;
}
void mal_url_pattern_result_free(void *result) { delete static_cast<Result *>(result); }
MalUrlPatternString mal_url_pattern_result_component(void *result, int field) {
  return borrow((static_cast<Result *>(result)->*results[field]).input);
}
size_t mal_url_pattern_group_count(void *pattern, int field) {
  return (static_cast<Pattern *>(pattern)->*components[field]).group_name_list.size();
}
MalUrlPatternString mal_url_pattern_group(void *pattern, void *result, int field,
    size_t index, MalUrlPatternString *value) {
  const auto &name = (static_cast<Pattern *>(pattern)->*components[field]).group_name_list[index];
  const auto &groups = (static_cast<Result *>(result)->*results[field]).groups;
  auto it = groups.find(name);
  *value = it != groups.end() && it->second ? borrow(*it->second) : MalUrlPatternString{};
  return borrow(name);
}
