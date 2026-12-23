#pragma once
// ZIP names without the UTF-8 flag, outside Windows (which has its own code page conversion).
#include <cstdint>
#include <string>
#include <vector>

// As the "cp" property of an open ZIP: names are handed to `silk_collect_zip_names` undecoded.
constexpr std::uint32_t kSilkCollectNames = 0x53494C4B;

// Where this thread's collected names go; null stops collecting.
void silk_collect_zip_names(std::vector<std::string> *names);

// The code page that fits all the names of one archive (65001 when they are UTF-8).
std::uint32_t silk_zip_code_page(const std::vector<std::string> &names);
