// Replaces the SDK's ZipItem.cpp outside Windows (see build.rs). There the SDK only knows UTF-8 and
// shows any other name as Latin-1, so names from Korean, Japanese or Chinese Windows are garbled.
// The SDK file itself is compiled unchanged below; only its name conversion goes through here.
#include "zip_names.h"

#include <iconv.h>

#include <algorithm>
#include <array>
#include <mutex>

#include "Common/MyWindows.h"
#include "Common/MyString.h"
#include "Common/StringConvert.h"
#include "Common/UTFConvert.h"

static void silk_decode_zip_name(UString &dest, const AString &src, UINT code_page);
#define MultiByteToUnicodeString2 silk_decode_zip_name
#include "7zip/Archive/Zip/ZipItem.cpp"
#undef MultiByteToUnicodeString2

namespace {

constexpr std::uint32_t kUtf8 = 65001;
constexpr std::uint32_t kDos = 437;

thread_local std::vector<std::string> *collected = nullptr;

std::mutex preferred_mutex;
std::vector<std::uint32_t> preferred;  // from the user's languages, most wanted first

struct Encoding { std::uint32_t code_page; const char *name; };
constexpr std::array<Encoding, 5> kEncodings{{
    {949, "CP949"}, {932, "CP932"}, {936, "CP936"}, {950, "CP950"}, {kDos, "CP437"}}};

// One converter per thread and code page; opening one for every name would be slow.
class Converters {
 public:
  Converters() { handles_.fill(reinterpret_cast<iconv_t>(-1)); }
  ~Converters() {
    for (iconv_t handle : handles_)
      if (handle != reinterpret_cast<iconv_t>(-1)) iconv_close(handle);
  }
  iconv_t get(std::uint32_t code_page) {
    for (size_t i = 0; i < kEncodings.size(); ++i) {
      if (kEncodings[i].code_page != code_page) continue;
      if (handles_[i] == reinterpret_cast<iconv_t>(-1)) handles_[i] = iconv_open("UTF-8", kEncodings[i].name);
      return handles_[i];
    }
    return reinterpret_cast<iconv_t>(-1);
  }

 private:
  std::array<iconv_t, kEncodings.size()> handles_;
};
thread_local Converters converters;

// False when some bytes do not exist in the code page.
bool to_utf8(const char *bytes, size_t size, std::uint32_t code_page, std::string &out) {
  iconv_t converter = converters.get(code_page);
  if (converter == reinterpret_cast<iconv_t>(-1)) return false;
  iconv(converter, nullptr, nullptr, nullptr, nullptr);
  out.assign(size * 4 + 4, '\0');
  char *input = const_cast<char *>(bytes);
  char *output = &out[0];
  size_t input_left = size, output_left = out.size();
  if (iconv(converter, &input, &input_left, &output, &output_left) != 0 || input_left != 0) return false;
  out.resize(out.size() - output_left);
  return true;
}

bool is_ascii(const std::string &name) {
  return std::all_of(name.begin(), name.end(), [](char c) { return static_cast<unsigned char>(c) < 0x80; });
}

// Everything that is not ASCII is a Hangul syllable or a symbol of KS X 1001, with some Hangul.
bool looks_korean(const std::vector<std::string> &names) {
  bool hangul = false;
  for (const std::string &name : names) {
    for (size_t i = 0; i < name.size(); ++i) {
      const unsigned lead = static_cast<unsigned char>(name[i]);
      if (lead < 0x80) continue;
      if (++i == name.size()) return false;
      const unsigned trail = static_cast<unsigned char>(name[i]);
      if (lead < 0xA1 || lead > 0xC8 || trail < 0xA1 || trail > 0xFE) return false;
      if (lead >= 0xB0) hangul = true;
    }
  }
  return hangul;
}

}  // namespace

void silk_collect_zip_names(std::vector<std::string> *names) { collected = names; }

std::uint32_t silk_zip_code_page(const std::vector<std::string> &names) {
  if (std::all_of(names.begin(), names.end(), [](const std::string &name) { return is_ascii(name) || CheckUTF8_AString(AString(name.c_str())); }))
    return kUtf8;
  std::vector<std::uint32_t> wanted;
  {
    std::lock_guard<std::mutex> lock(preferred_mutex);
    wanted = preferred;
  }
  std::string ignored;
  for (std::uint32_t code_page : wanted) {
    if (std::all_of(names.begin(), names.end(), [&](const std::string &name) {
          return is_ascii(name) || to_utf8(name.data(), name.size(), code_page, ignored);
        }))
      return code_page;
  }
  return looks_korean(names) ? 949 : kDos;
}

// The code pages of the user's languages, tried in this order.
extern "C" void silk_7zip_set_code_pages(const std::uint32_t *code_pages, std::uint32_t count) {
  std::lock_guard<std::mutex> lock(preferred_mutex);
  preferred.assign(code_pages, code_pages + count);
}

static void silk_decode_zip_name(UString &dest, const AString &src, UINT code_page) {
  const std::string name(src.Ptr(), src.Len());
  if (code_page == kSilkCollectNames) {
    if (collected) collected->push_back(name);
    dest.Empty();
    return;
  }
  const bool known = std::any_of(kEncodings.begin(), kEncodings.end(),
                                 [&](const Encoding &encoding) { return encoding.code_page == code_page; });
  if (!known) code_page = silk_zip_code_page({name});
  std::string utf8;
  if (code_page == kUtf8 || is_ascii(name)) {
    ConvertUTF8ToUnicode(src, dest);
  } else if (to_utf8(name.data(), name.size(), code_page, utf8) || to_utf8(name.data(), name.size(), kDos, utf8)) {
    ConvertUTF8ToUnicode(AString(utf8.c_str()), dest);
  } else {
    dest.Empty();
    for (const char c : name) dest += static_cast<wchar_t>(static_cast<unsigned char>(c));
  }
}
