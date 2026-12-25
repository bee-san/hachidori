// SPDX-License-Identifier: GPL-3.0-or-later
//
// Reads an imported package back as the rows of its Yomitan banks, for the
// dictionary collection export (docs/yomitan-collection.md). The record layouts
// are those of hoshidicts' src/importer.cpp, for every marker query.cpp reads.
#pragma once

#include <algorithm>
#include <array>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#include <glaze/glaze.hpp>
#include <zstd.h>

#include "blob_file.hpp"
#include "memory/memory.hpp"
#include "memory/page_cache.hpp"

namespace hdw {

// A package whose rows cannot be read.
class PackageError : public std::runtime_error {
 public:
  using std::runtime_error::runtime_error;
};

class DictionaryRows {
 public:
  DictionaryRows(const std::filesystem::path& directory, int version)
      : version_(version), blobs_(BlobFile::open(directory / "blobs.bin", cache_)) {
    if (!blobs_) {
      throw PackageError("could not read blobs.bin");
    }
    if (version == 4 || version == 6) {
      if (std::string trained; memory::read_file(directory / "dict.zstd", trained)) {
        zstd_dict_.reset(ZSTD_createDDict(trained.data(), trained.size()));
      }
      if (!zstd_dict_) {
        throw PackageError("could not read dict.zstd");
      }
    }
    read_record_offsets(directory);
  }

  // The next rows as a JSON array of about `max_bytes`, in bank order, each
  // with its record type first; "[]" after the last one.
  //   [0, expression, reading, definitionTags, rules, score, glossary, termTags]
  //   [1, expression, mode, data]                          a term_meta_bank row
  //   [2, character, onyomi, kunyomi, tags, meanings, stats]
  //   [3, character, mode, data]                           a kanji_meta_bank row
  void next(size_t max_bytes, std::string& out) {
    out = "[";
    while (at_ < records_.size() && out.size() < max_bytes) {
      if (out.size() > 1) {
        out += ',';
      }
      BlobPins pins;
      BlobCursor record(blobs_, records_[at_++], pins);
      const auto type = read_value<uint8_t>(record);
      out += '[';
      out += std::to_string(type);
      switch (type) {
        case 0:
          write_term(record, pins, out);
          break;
        case 1:
        case 3:
          write_string(text<uint16_t>(record), out);
          write_string(text<uint8_t>(record), out);
          write_raw(text<uint32_t>(record), out);
          break;
        case 2:
          write_kanji(record, out);
          break;
        default:
          throw PackageError("blobs.bin has a record of an unknown type");
      }
      out += ']';
    }
    out += ']';
  }

 private:
  static constexpr size_t PAGE_BYTES = 1024 * 1024;
  static constexpr size_t CACHE_BYTES = 16 * PAGE_BYTES;

  struct FreeDDict {
    void operator()(ZSTD_DDict* dict) const { ZSTD_freeDDict(dict); }
  };
  struct FreeDCtx {
    void operator()(ZSTD_DCtx* context) const { ZSTD_freeDCtx(context); }
  };

  // blobs.bin ends with one offset list per key, [count][record offset...]; a
  // hash.table slot is [key hash][list offset], so the smallest offset in the
  // table is where the lists start. A term is listed by expression and reading.
  void read_record_offsets(const std::filesystem::path& directory) {
    const auto table = BlobFile::open(directory / "hash.table", cache_, memory::page_kind::index);
    uint64_t lists = blobs_.size();
    for (uint64_t slot = sizeof(uint32_t); slot + 2 * sizeof(uint64_t) <= table.size(); slot += 2 * sizeof(uint64_t)) {
      std::array<uint64_t, 2> entry{};
      table.copy(slot, sizeof(entry), entry.data());
      if (const auto [hash, list] = entry; hash != 0) {
        lists = std::min(lists, list);
      }
    }
    while (lists < blobs_.size()) {
      uint32_t count = 0;
      blobs_.copy(lists, sizeof(count), &count);
      lists += sizeof(count);
      const size_t first = records_.size();
      records_.resize(first + count);
      blobs_.copy(lists, count * sizeof(uint64_t), records_.data() + first);
      lists += count * sizeof(uint64_t);
    }
    std::ranges::sort(records_);
    records_.erase(std::ranges::unique(records_).begin(), records_.end());
  }

  template <typename Length>
  static std::string_view text(BlobCursor& record) {
    return record.str(read_value<Length>(record));
  }

  static void write_raw(std::string_view json, std::string& out) {
    out += ',';
    out += json.empty() ? std::string_view{"null"} : json;
  }

  static void append_json(const auto& value, std::string& out) {
    struct Options : glz::opts {
      bool escape_control_characters = true;
    };
    std::string json;
    if (glz::write<Options{}>(value, json)) {
      throw PackageError("could not write a row as JSON");
    }
    out += json;
  }

  static void write_string(std::string_view value, std::string& out) {
    out += ',';
    append_json(value, out);
  }

  void write_term(BlobCursor& record, BlobPins& pins, std::string& out) const {
    write_string(text<uint16_t>(record), out);
    write_string(text<uint16_t>(record), out);
    const auto glossary_offset = read_value<uint64_t>(record);
    const auto glossary_size = read_value<uint32_t>(record);
    write_string(text<uint8_t>(record), out);
    write_string(text<uint8_t>(record), out);
    const auto term_tags = text<uint8_t>(record);
    if (version_ >= 2) {
      skip_form_of(record);
    }
    double score = 0;
    if (version_ >= 5) {
      score = read_value<double>(record);
    } else if (version_ >= 3) {
      score = read_value<int32_t>(record);
    }
    out += ',';
    append_json(score, out);
    out += ',';
    append_glossary({reinterpret_cast<const char*>(blobs_.range(glossary_offset, glossary_size, pins)), glossary_size},
                    out);
    write_string(term_tags, out);
  }

  static void skip_form_of(BlobCursor& record) {
    for (auto forms = read_value<uint32_t>(record); forms > 0; --forms) {
      text<uint32_t>(record);
      for (auto rules = read_value<uint32_t>(record); rules > 0; --rules) {
        text<uint32_t>(record);
      }
    }
  }

  void append_glossary(std::string_view compressed, std::string& out) const {
    const auto size = ZSTD_getFrameContentSize(compressed.data(), compressed.size());
    if (size == ZSTD_CONTENTSIZE_ERROR || size == ZSTD_CONTENTSIZE_UNKNOWN) {
      throw PackageError("a glossary is damaged");
    }
    const size_t start = out.size();
    out.resize(start + size);
    if (ZSTD_isError(ZSTD_decompress_usingDDict(context_.get(), out.data() + start, size, compressed.data(),
                                                compressed.size(), zstd_dict_.get()))) {
      throw PackageError("a glossary is damaged");
    }
  }

  static void write_kanji(BlobCursor& record, std::string& out) {
    write_string(text<uint8_t>(record), out);
    for (int field = 0; field < 3; ++field) {
      write_string(text<uint16_t>(record), out);
    }
    out += ",[";
    const auto meanings = read_value<uint16_t>(record);
    for (uint16_t i = 0; i < meanings; ++i) {
      if (i > 0) {
        out += ',';
      }
      append_json(text<uint16_t>(record), out);
    }
    out += "],{";
    const auto stats = read_value<uint16_t>(record);
    for (uint16_t i = 0; i < stats; ++i) {
      if (i > 0) {
        out += ',';
      }
      append_json(text<uint16_t>(record), out);
      out += ':';
      append_json(text<uint16_t>(record), out);
    }
    out += '}';
  }

  int version_;
  std::shared_ptr<memory::page_cache> cache_ = std::make_shared<memory::page_cache>(PAGE_BYTES, CACHE_BYTES);
  BlobFile blobs_;
  std::unique_ptr<ZSTD_DDict, FreeDDict> zstd_dict_;
  std::unique_ptr<ZSTD_DCtx, FreeDCtx> context_{ZSTD_createDCtx()};
  std::vector<uint64_t> records_;
  size_t at_ = 0;
};

}  // namespace hdw
