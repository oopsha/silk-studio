#include "Common/MyCom.h"
#include "Common/StringConvert.h"
#include "Windows/PropVariant.h"
#include "Windows/PropVariantConv.h"
#include "Windows/FileName.h"
#include "Windows/FileDir.h"
#include "Windows/TimeUtils.h"
#include "Windows/FileFind.h"
#include "7zip/Archive/IArchive.h"
#include "7zip/Common/FileStreams.h"
#include "7zip/IPassword.h"
#include "7zip/ICoder.h"
#include "7zip/Common/StreamUtils.h"

// SDK self-registration (formats and codecs) lives in static initializers of the
// SDK objects; build.rs links that library with whole-archive so none are dropped.
// The stock Deflate codec registration is excluded from the SDK list: SilkDeflate
// (parallel_deflate.h) registers the same codec id.

#include <unordered_set>
#include <thread>
#include <system_error>
#include <cwctype>
#include <atomic>
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <utility>
#include <vector>
#include <mutex>
#include <condition_variable>
#include <string>
#include "../C/7zCrc.h"
#include "parallel_deflate.h"
#ifndef _WIN32
#include "zip_names.h"
#endif

using NWindows::NCOM::CPropVariant;

struct SilkZipSdkInput {
  const char *source_path;
  const char *archive_path;
  std::uint64_t size;
  std::int64_t modified_seconds;
  int is_directory;
};

using SilkZipProgress = int (*)(std::uint64_t, std::uint64_t, std::uint32_t,
                                std::uint32_t, void *);
using SilkZipListedEntry = int (*)(const char *, std::uint64_t, int, int, int, void *);

// What happened to a file whose turn came after the archive was started.
enum : std::uint8_t {
  kSilkFileUnchanged = 0,
  kSilkFileChanged = 1,  // compressed with its new content
  kSilkFileDeleted = 2,  // left out
  kSilkFileInUse = 3,    // left out: another program holds it open for writing
};

struct SilkZipFileTiming {
  std::uint64_t opened_us;
  std::uint64_t released_us;
};

static UString from_utf8(const char *value) {
  if (!value) return UString();
  return MultiByteToUnicodeString(value, CP_UTF8);
}

static FString file_system_path(const char *value) {
  return us2fs(from_utf8(value));
}

struct ZipItem {
  UString archive_path;
  FString source_path;
  std::uint64_t size;
  std::int64_t modified_seconds;
  bool is_directory;
};

// A file being compressed, which adds the bytes read to `read_bytes` as they are read: a large
// file would otherwise show no progress until all of it is done. Everything else is passed on.
// Bytes read again after a seek back are not counted twice; whatever was not read (an empty or
// shrunk file) is added when the stream is released, so a finished file counts its full size.
class CountingInStream final : public IInStream,
                               public IStreamGetSize,
                               public IStreamGetProps,
                               public IStreamGetProps2,
                               public IStreamGetProp,
                               public CMyUnknownImp {
  Z7_COM_UNKNOWN_IMP_6(IInStream, ISequentialInStream, IStreamGetSize, IStreamGetProps,
                       IStreamGetProps2, IStreamGetProp)
  Z7_IFACE_COM7_IMP(ISequentialInStream)
  Z7_IFACE_COM7_IMP(IInStream)
  Z7_IFACE_COM7_IMP(IStreamGetSize)
  Z7_IFACE_COM7_IMP(IStreamGetProps)
  Z7_IFACE_COM7_IMP(IStreamGetProps2)
  Z7_IFACE_COM7_IMP(IStreamGetProp)

 public:
  CountingInStream(CInFileStream *file, std::uint64_t size, std::atomic<std::uint64_t> *read_bytes)
      : file_(file), holder_(file), size_(size), read_bytes_(read_bytes) {}
  ~CountingInStream() {
    if (counted_ < size_) *read_bytes_ += size_ - counted_;
  }

 private:
  CInFileStream *file_;
  CMyComPtr<IInStream> holder_;
  std::uint64_t size_;
  std::atomic<std::uint64_t> *read_bytes_;
  std::uint64_t position_ = 0;
  std::uint64_t counted_ = 0;
};

Z7_COM7F_IMF(CountingInStream::Read(void *data, UInt32 size, UInt32 *processed_size)) {
  UInt32 processed = 0;
  const HRESULT result = static_cast<IInStream *>(file_)->Read(data, size, &processed);
  if (processed_size) *processed_size = processed;
  position_ += processed;
  if (position_ > counted_) {
    // Never more than the size the progress expects, even if the file grew meanwhile.
    const std::uint64_t end = (std::min)(position_, size_);
    if (end > counted_) *read_bytes_ += end - counted_;
    counted_ = (std::max)(counted_, end);
  }
  return result;
}

Z7_COM7F_IMF(CountingInStream::Seek(Int64 offset, UInt32 seek_origin, UInt64 *new_position)) {
  UInt64 position = 0;
  const HRESULT result = static_cast<IInStream *>(file_)->Seek(offset, seek_origin, &position);
  if (result == S_OK) position_ = position;
  if (new_position) *new_position = position;
  return result;
}

Z7_COM7F_IMF(CountingInStream::GetSize(UInt64 *size)) {
  return static_cast<IStreamGetSize *>(file_)->GetSize(size);
}

Z7_COM7F_IMF(CountingInStream::GetProps(UInt64 *size, FILETIME *c_time, FILETIME *a_time,
                                        FILETIME *m_time, UInt32 *attrib)) {
  return static_cast<IStreamGetProps *>(file_)->GetProps(size, c_time, a_time, m_time, attrib);
}

Z7_COM7F_IMF(CountingInStream::GetProps2(CStreamFileProps *props)) {
  return static_cast<IStreamGetProps2 *>(file_)->GetProps2(props);
}

Z7_COM7F_IMF(CountingInStream::GetProperty(PROPID prop_id, PROPVARIANT *value)) {
  return static_cast<IStreamGetProp *>(file_)->GetProperty(prop_id, value);
}

Z7_COM7F_IMF(CountingInStream::ReloadProps()) {
  return static_cast<IStreamGetProp *>(file_)->ReloadProps();
}

class SilkZipUpdateCallback final : public IArchiveUpdateCallback2,
                                    public ICryptoGetTextPassword2,
                                    public IInFileStream_Callback,
                                    public CMyUnknownImp {
  Z7_COM_UNKNOWN_IMP_2(IArchiveUpdateCallback2, ICryptoGetTextPassword2)

 public:
  SilkZipUpdateCallback(const std::vector<ZipItem> *items, UString password,
                        std::uint64_t total_bytes, SilkZipProgress progress,
                        void *progress_context, SilkZipFileTiming *timings,
                        std::uint8_t *states = nullptr,
                        std::atomic<std::uint32_t> *current = nullptr)
      : items_(items), password_(std::move(password)), total_bytes_(total_bytes),
        progress_(progress), progress_context_(progress_context), timings_(timings),
        states_(states), current_(current) {
    // Folders need no reading; they count as done from the start.
    for (const ZipItem &item : *items_)
      if (item.is_directory) ++directories_;
  }

  // Progress counts what has been read, not what has been written. Several threads compress
  // ahead while the archive is written strictly in order, so the written count stands still
  // while thousands of files are done, or while one large file holds up those after it.
  // Returns false when the job was cancelled. The callers run on different threads (the SDK's,
  // the ticker of silk_7zip_create_archive), so the reports are taken one at a time.
  bool report() {
    if (aborted_.load()) return false;
    if (!progress_) return true;
    std::lock_guard<std::mutex> lock(report_mutex_);
    if (progress_(read_bytes_.load(), total_bytes_, directories_ + read_entries_.load(),
                  static_cast<std::uint32_t>(items_->size()), progress_context_)) {
      aborted_.store(true);
      return false;
    }
    return true;
  }

  HRESULT InFileStream_On_Error(UINT_PTR, DWORD error) override {
    return error ? HRESULT_FROM_WIN32(error) : E_FAIL;
  }

  // A file's stream is released once the file has been read and compressed; its bytes were
  // counted while it was read (CountingInStream).
  void InFileStream_On_Destroy(CInFileStream *, UINT_PTR index) override {
    if (timings_) timings_[index].released_us = elapsed_us();
    ++read_entries_;
  }

  Z7_COM7F_IMF(SetTotal(UInt64)) { return S_OK; }

  Z7_COM7F_IMF(SetCompleted(const UInt64 *)) { return report() ? S_OK : E_ABORT; }

  Z7_COM7F_IMF(GetUpdateItemInfo(UInt32, Int32 *new_data, Int32 *new_properties,
                                 UInt32 *index_in_archive)) {
    if (new_data) *new_data = 1;
    if (new_properties) *new_properties = 1;
    if (index_in_archive) *index_in_archive = static_cast<UInt32>(-1);
    return S_OK;
  }

  Z7_COM7F_IMF(GetProperty(UInt32 index, PROPID property, PROPVARIANT *value)) {
    if (!value || index >= items_->size()) return E_INVALIDARG;
    const ZipItem &item = (*items_)[index];
    CPropVariant property_value;
    switch (property) {
      case kpidIsAnti:
        property_value = false;
        break;
      case kpidPath:
        property_value = item.archive_path;
        break;
      case kpidIsDir:
        property_value = item.is_directory;
        break;
      case kpidAttrib:
#ifdef _WIN32
        if (!item.is_directory) property_value = static_cast<UInt32>(0x20);  // ARCHIVE
        else property_value = static_cast<UInt32>(0x10);                     // DIRECTORY
#else
        // ZIP written on a Unix host stores the mode in the high 16 bits (0x8000 marks it).
        if (!item.is_directory)
          property_value = static_cast<UInt32>(0x20 | 0x8000 | (0100644u << 16));
        else
          property_value = static_cast<UInt32>(0x10 | 0x8000 | (040755u << 16));
#endif
        break;
      case kpidSize:
        property_value = static_cast<UInt64>(item.is_directory ? 0 : item.size);
        break;
      case kpidMTime: {
        constexpr std::int64_t kUnixToFileTimeSeconds = 11644473600LL;
        const std::int64_t seconds = std::max<std::int64_t>(0, item.modified_seconds) +
                                     kUnixToFileTimeSeconds;
        if (seconds > 0) {
          const UInt64 ticks = static_cast<UInt64>(seconds) * 10000000ULL;
          FILETIME file_time;
          file_time.dwLowDateTime = static_cast<DWORD>(ticks);
          file_time.dwHighDateTime = static_cast<DWORD>(ticks >> 32);
          property_value = file_time;
        }
        break;
      }
      default:
        property_value.Detach(value);
        return S_OK;
    }
    property_value.Detach(value);
    return S_OK;
  }

  Z7_COM7F_IMF(GetStream(UInt32 index, ISequentialInStream **stream)) {
    if (!stream || index >= items_->size()) return E_INVALIDARG;
    *stream = nullptr;
    const ZipItem &item = (*items_)[index];
    if (item.is_directory) return S_OK;
    CInFileStream *stream_spec = new CInFileStream;
    CMyComPtr<ISequentialInStream> stream_local(stream_spec);
    if (aborted_.load()) return E_ABORT;
    if (!stream_spec->Open(item.source_path)) {
      const std::uint8_t reason = open_failure_reason();
      if (!states_ || reason == kSilkFileUnchanged) return E_FAIL;
      // S_FALSE makes the SDK leave this entry out and carry on with the rest.
      states_[index] = reason;
      read_bytes_ += item.size;
      ++read_entries_;
      return S_FALSE;
    }
    if (current_) current_->store(index);
    if (states_ && differs_from_listing(stream_spec, item)) states_[index] = kSilkFileChanged;
    if (timings_) timings_[index].opened_us = elapsed_us();
    stream_spec->CallbackRef = index;
    stream_spec->Callback = this;
    CMyComPtr<ISequentialInStream> counting(
        new CountingInStream(stream_spec, item.size, &read_bytes_));
    *stream = counting.Detach();
    return S_OK;
  }

  Z7_COM7F_IMF(SetOperationResult(Int32 result)) {
    if (result != 0) return E_FAIL;
    return report() ? S_OK : E_ABORT;
  }

  Z7_COM7F_IMF(GetVolumeSize(UInt32, UInt64 *)) { return S_FALSE; }
  Z7_COM7F_IMF(GetVolumeStream(UInt32, ISequentialOutStream **)) { return E_NOTIMPL; }

  Z7_COM7F_IMF(CryptoGetTextPassword2(Int32 *password_is_defined, BSTR *password)) {
    if (!password_is_defined || !password) return E_INVALIDARG;
    *password_is_defined = password_.IsEmpty() ? 0 : 1;
    *password = nullptr;
    if (password_.IsEmpty()) return S_OK;
    return StringToBstr(password_, password);
  }

 private:
  // Why the last open failed, or `kSilkFileUnchanged` for a failure that must stop the job.
  static std::uint8_t open_failure_reason() {
#ifdef _WIN32
    const DWORD error = ::GetLastError();
    if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) return kSilkFileDeleted;
    if (error == ERROR_SHARING_VIOLATION || error == ERROR_LOCK_VIOLATION) return kSilkFileInUse;
#else
    if (errno == ENOENT) return kSilkFileDeleted;
#endif
    return kSilkFileUnchanged;
  }

  // Whether the opened file has another size or time than when the inputs were listed.
  static bool differs_from_listing(CInFileStream *file, const ZipItem &item) {
    UInt64 size = 0;
    FILETIME modified{};
    if (static_cast<IStreamGetProps *>(file)->GetProps(&size, nullptr, nullptr, &modified,
                                                       nullptr) != S_OK)
      return false;
    const UInt64 ticks =
        (static_cast<UInt64>(modified.dwHighDateTime) << 32) | modified.dwLowDateTime;
    const std::int64_t seconds =
        static_cast<std::int64_t>(ticks / 10000000ULL) - 11644473600LL;
    return size != item.size || (item.modified_seconds > 0 && seconds != item.modified_seconds);
  }

  std::uint64_t elapsed_us() const {
    // Zero indicates that the stream event was never observed.
    return 1 + std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::steady_clock::now() - started_).count();
  }

  const std::vector<ZipItem> *items_;
  UString password_;
  std::uint64_t total_bytes_;
  SilkZipProgress progress_;
  void *progress_context_;
  SilkZipFileTiming *timings_;
  // One `kSilkFile...` per item; null when a file that cannot be opened must stop the job.
  std::uint8_t *states_;
  std::atomic<std::uint32_t> *current_;
  const std::chrono::steady_clock::time_point started_ = std::chrono::steady_clock::now();
  std::uint32_t directories_ = 0;
  std::atomic<std::uint32_t> read_entries_{0};
  std::atomic<std::uint64_t> read_bytes_{0};
  std::atomic<bool> aborted_{false};
  std::mutex report_mutex_;
};

static GUID archive_format_clsid(Byte format_id) {
  return GUID{0x23170F69, 0x40C1, 0x278A,
              {0x10, 0x00, 0x00, 0x01, 0x10, format_id, 0x00, 0x00}};
}
static const GUID CLSID_SilkZipFormat = archive_format_clsid(0x01);
static const GUID CLSID_SilkTarFormat = archive_format_clsid(0xEE);
static const GUID CLSID_SilkXzFormat = archive_format_clsid(0x0C);
static const GUID CLSID_Silk7zFormat = archive_format_clsid(0x07);

class SilkZipOpenCallback final : public IArchiveOpenCallback,
                                  public IArchiveOpenVolumeCallback,
                                  public ICryptoGetTextPassword,
                                  public CMyUnknownImp {
  Z7_COM_UNKNOWN_IMP_3(IArchiveOpenCallback, IArchiveOpenVolumeCallback, ICryptoGetTextPassword)

 public:
  bool password_requested = false;
  bool password_used = false;
  UString password;

  // Whether opening failed for want of a (correct) password. With a wrong one the handler only
  // reports that it cannot read the headers.
  bool password_failed(HRESULT result) const {
    return password_requested || (result != S_OK && password_used);
  }

  Z7_COM7F_IMF(CryptoGetTextPassword(BSTR *value)) {
    if (!value) return E_INVALIDARG;
    *value = nullptr;
    if (password.IsEmpty()) {
      password_requested = true;
      return E_ABORT;
    }
    password_used = true;
    return StringToBstr(password, value);
  }

  explicit SilkZipOpenCallback(FString archive_path)
      : archive_path_(std::move(archive_path)) {
    const int separator = NWindows::NFile::NName::FindSepar(archive_path_.Ptr());
    if (separator >= 0) {
      parent_path_ = archive_path_.Left(static_cast<unsigned>(separator + 1));
      archive_name_ = archive_path_.Ptr() + separator + 1;
    } else {
      archive_name_ = archive_path_;
    }
    NWindows::NFile::NName::NormalizeDirPathPrefix(parent_path_);
  }

  Z7_COM7F_IMF(SetTotal(const UInt64 *, const UInt64 *)) { return S_OK; }
  Z7_COM7F_IMF(SetCompleted(const UInt64 *, const UInt64 *)) { return S_OK; }

  Z7_COM7F_IMF(GetProperty(PROPID property, PROPVARIANT *value)) {
    if (!value) return E_INVALIDARG;
    CPropVariant property_value;
    if (property == kpidName) property_value = fs2us(archive_name_);
    property_value.Detach(value);
    return S_OK;
  }

  Z7_COM7F_IMF(GetStream(const wchar_t *name, IInStream **stream)) {
    if (!name || !stream) return E_INVALIDARG;
    *stream = nullptr;
    UString volume_name(name);
    if (volume_name.IsEmpty() || volume_name.Find(L'/') >= 0 ||
        volume_name.Find(L'\\') >= 0 || volume_name.Find(L":") >= 0 ||
        (volume_name.Len() == 1 && volume_name[0] == L'.') ||
        (volume_name.Len() == 2 && volume_name[0] == L'.' && volume_name[1] == L'.'))
      return S_FALSE;

    FString full_path;
    const FString relative_path = us2fs(volume_name);
    if (!NWindows::NFile::NName::GetFullPath(parent_path_.Ptr(), relative_path, full_path))
      return S_FALSE;
    CInFileStream *file_spec = new CInFileStream;
    CMyComPtr<IInStream> file_stream = file_spec;
    if (!file_spec->Open(full_path)) return S_FALSE;
    *stream = file_stream.Detach();
    return S_OK;
  }

 private:
  FString archive_path_;
  FString parent_path_;
  FString archive_name_;
};

STDAPI CreateObject(const GUID *clsid, const GUID *iid, void **outObject);

// format: 0 = ZIP, 1 = TAR (uncompressed), 2 = XZ (single file, LZMA2), 3 = 7Z (LZMA2, optional AES).
namespace {
unsigned extract_thread_count();
}  // namespace

extern "C" int silk_7zip_create_archive(std::uint32_t format,
                                     const char *output_path,
                                     const SilkZipSdkInput *inputs,
                                     std::uint32_t input_count,
                                     std::uint32_t compression_level,
                                     const char *password,
                                     std::uint64_t total_bytes,
                                     SilkZipProgress progress,
                                     void *progress_context,
                                     SilkZipFileTiming *timings,
                                     std::uint8_t *states,
                                     std::uint32_t *current) {
  if (!output_path || (!inputs && input_count != 0)) return static_cast<int>(E_INVALIDARG);

  std::vector<ZipItem> items;
  items.reserve(input_count);
  for (std::uint32_t i = 0; i < input_count; ++i) {
    UString archive_path = from_utf8(inputs[i].archive_path);
    if (archive_path.IsEmpty()) return static_cast<int>(E_INVALIDARG);
    items.push_back(ZipItem{std::move(archive_path), file_system_path(inputs[i].source_path),
                            inputs[i].size, inputs[i].modified_seconds,
                            inputs[i].is_directory != 0});
  }

  const FString native_output_path = file_system_path(output_path);
  static std::once_flag crc_initialized;
  std::call_once(crc_initialized, CrcGenerateTable);
  COutFileStream *output_spec = new COutFileStream;
  CMyComPtr<IOutStream> output_stream = output_spec;
  if (!output_spec->Create_ALWAYS(native_output_path)) return static_cast<int>(E_FAIL);

  CMyComPtr<IOutArchive> archive;
  if (format > 3) return static_cast<int>(E_INVALIDARG);
  const GUID *clsid = format == 1 ? &CLSID_SilkTarFormat
                    : format == 2 ? &CLSID_SilkXzFormat
                    : format == 3 ? &CLSID_Silk7zFormat : &CLSID_SilkZipFormat;
  HRESULT result = CreateObject(clsid, &IID_IOutArchive, reinterpret_cast<void **>(&archive));
  if (result != S_OK) return static_cast<int>(result);

  if (format == 0) {
    CMyComPtr<ISetProperties> set_properties;
    result = archive->QueryInterface(IID_ISetProperties,
                                     reinterpret_cast<void **>(&set_properties));
    if (result != S_OK) return static_cast<int>(result);

    const wchar_t *property_names[] = {L"m", L"x", L"em", L"cu", L"mt"};
    CPropVariant property_values[5];
    property_values[0] = L"Deflate";
    property_values[1] = static_cast<UInt32>(compression_level);
    property_values[2] = L"ZipCrypto";
    property_values[3] = true;
    // Deflate compresses each entry on its own, so entries go to several threads like extraction.
    property_values[4] = static_cast<UInt32>(extract_thread_count());
    result = set_properties->SetProperties(property_names, property_values, 5);
    if (result != S_OK) return static_cast<int>(result);
  } else if (format == 3) {
    CMyComPtr<ISetProperties> set_properties;
    result = archive->QueryInterface(IID_ISetProperties,
                                     reinterpret_cast<void **>(&set_properties));
    if (result != S_OK) return static_cast<int>(result);
    // Same reasoning as XZ: without an explicit LZMA2 block size, levels 6 and 9 compress
    // one huge block on a single thread.
    const wchar_t *property_names[] = {L"x", L"c4m", L"he"};
    CPropVariant property_values[3];
    property_values[0] = static_cast<UInt32>(compression_level);
    property_values[2] = true;  // hide file names when a password is set
    const bool encrypted = password && *password;
    UInt32 count = 1;
    if (compression_level >= 6) {
      count = 2;
      if (encrypted) count = 3;
    } else if (encrypted) {
      property_names[1] = L"he";
      property_values[1] = true;
      count = 2;
    }
    result = set_properties->SetProperties(property_names, property_values, count);
    if (result != S_OK) return static_cast<int>(result);
  } else if (format == 2) {
    CMyComPtr<ISetProperties> set_properties;
    result = archive->QueryInterface(IID_ISetProperties,
                                     reinterpret_cast<void **>(&set_properties));
    if (result != S_OK) return static_cast<int>(result);
    // At normal and maximum levels LZMA2 would otherwise emit a single block of up
    // to 4x the dictionary, which cannot be compressed in parallel. 4 MiB blocks
    // let every core work (about 2% larger output, roughly 10x faster on 24 cores).
    const wchar_t *property_names[] = {L"x", L"s4m"};
    CPropVariant property_values[2];
    property_values[0] = static_cast<UInt32>(compression_level);
    result = set_properties->SetProperties(property_names, property_values,
                                           compression_level >= 6 ? 2 : 1);
    if (result != S_OK) return static_cast<int>(result);
  }

  const UString password_string = from_utf8(password ? password : "");
  SilkZipUpdateCallback *callback_spec = new SilkZipUpdateCallback(
      &items, password_string, total_bytes, progress, progress_context, timings,
      // XZ holds exactly one file: without it there is nothing to write.
      format == 2 ? nullptr : states,
      // Rust passes an AtomicU32, which has the layout of the integer.
      reinterpret_cast<std::atomic<std::uint32_t> *>(current));
  CMyComPtr<IArchiveUpdateCallback> callback = callback_spec;
  // The SDK calls back only when it writes an entry, which can pause for a long time (see
  // `report`); a ticker keeps the progress (and a cancel request) moving in between.
  std::mutex ticker_mutex;
  std::condition_variable ticker_wake;
  bool ticker_stop = false;
  std::thread ticker([&] {
    std::unique_lock<std::mutex> lock(ticker_mutex);
    while (!ticker_wake.wait_for(lock, std::chrono::milliseconds(200), [&] { return ticker_stop; })) {
      lock.unlock();
      const bool keep_going = callback_spec->report();
      lock.lock();
      if (!keep_going) break;
    }
  });
  result = archive->UpdateItems(output_stream, input_count, callback);
  {
    std::lock_guard<std::mutex> lock(ticker_mutex);
    ticker_stop = true;
  }
  ticker_wake.notify_all();
  ticker.join();
  if (result == S_OK && output_spec->Close() != S_OK) result = E_FAIL;
  return static_cast<int>(result);
}

namespace {
// Pass-through input that accumulates the gzip trailer CRC and size.
class CrcInStream final : public ISequentialInStream, public CMyUnknownImp {
  Z7_IFACES_IMP_UNK_1(ISequentialInStream)
 public:
  CMyComPtr<ISequentialInStream> inner;
  UInt32 crc = CRC_INIT_VAL;
  UInt64 size = 0;
};

Z7_COM7F_IMF(CrcInStream::Read(void *data, UInt32 count, UInt32 *processed)) {
  UInt32 read = 0;
  const HRESULT result = inner->Read(data, count, &read);
  crc = CrcUpdate(crc, data, read);
  size += read;
  if (processed) *processed = read;
  return result;
}

class GzipProgress final : public ICompressProgressInfo, public CMyUnknownImp {
  Z7_IFACES_IMP_UNK_1(ICompressProgressInfo)
 public:
  std::uint64_t total_bytes = 0;
  SilkZipProgress callback = nullptr;
  void *context = nullptr;
};

Z7_COM7F_IMF(GzipProgress::SetRatioInfo(const UInt64 *in_size, const UInt64 *)) {
  if (callback && in_size && callback(*in_size, total_bytes, 0, 1, context)) return E_ABORT;
  return S_OK;
}

void put_u32_le(Byte *out, UInt32 value) {
  for (int i = 0; i < 4; ++i) out[i] = static_cast<Byte>(value >> (8 * i));
}
}  // namespace

// Writes one gzip member: header, raw Deflate from the parallel encoder, CRC32 and
// ISIZE. `name` may be null; level is 1 (fast), 6 or 9.
extern "C" int silk_7zip_gzip_file(const char *input_path, const char *output_path,
                                    const char *name, std::int64_t modified_seconds,
                                    std::uint32_t level, std::uint64_t total_bytes,
                                    SilkZipProgress progress, void *progress_context) {
  if (!input_path || !output_path) return static_cast<int>(E_INVALIDARG);
  static std::once_flag crc_initialized;
  std::call_once(crc_initialized, CrcGenerateTable);

  CInFileStream *input_spec = new CInFileStream;
  CMyComPtr<ISequentialInStream> input_file = input_spec;
  if (!input_spec->Open(file_system_path(input_path))) return static_cast<int>(E_FAIL);
  COutFileStream *output_spec = new COutFileStream;
  CMyComPtr<ISequentialOutStream> output = output_spec;
  if (!output_spec->Create_ALWAYS(file_system_path(output_path))) return static_cast<int>(E_FAIL);

  const std::string file_name = name ? name : "";
  Byte header[10] = {0x1f, 0x8b, 8, static_cast<Byte>(file_name.empty() ? 0 : 8)};
  put_u32_le(header + 4, static_cast<UInt32>(
      std::clamp<std::int64_t>(modified_seconds, 0, 0xFFFFFFFFLL)));
  header[8] = level >= 9 ? 2 : level <= 1 ? 4 : 0;
  header[9] = 255;
  HRESULT result = WriteStream(output, header, sizeof(header));
  if (result == S_OK && !file_name.empty())
    result = WriteStream(output, file_name.c_str(), file_name.size() + 1);
  if (result != S_OK) return static_cast<int>(result);

  CrcInStream *crc_spec = new CrcInStream;
  CMyComPtr<ISequentialInStream> crc_stream = crc_spec;
  crc_spec->inner = input_file;
  GzipProgress *progress_spec = new GzipProgress;
  CMyComPtr<ICompressProgressInfo> progress_info = progress_spec;
  progress_spec->total_bytes = total_bytes;
  progress_spec->callback = progress;
  progress_spec->context = progress_context;

  SilkDeflate::Encoder *encoder_spec = new SilkDeflate::Encoder;
  CMyComPtr<ICompressCoder> encoder = encoder_spec;
  PROPID level_id = NCoderPropID::kLevel;
  CPropVariant level_value;
  level_value = static_cast<UInt32>(level);
  result = static_cast<ICompressSetCoderProperties *>(encoder_spec)
               ->SetCoderProperties(&level_id, &level_value, 1);
  if (result != S_OK) return static_cast<int>(result);
  result = encoder->Code(crc_stream, output, nullptr, nullptr, progress_info);
  if (result != S_OK) return static_cast<int>(result);

  Byte trailer[8];
  put_u32_le(trailer, CRC_GET_DIGEST(crc_spec->crc));
  put_u32_le(trailer + 4, static_cast<UInt32>(crc_spec->size));
  result = WriteStream(output, trailer, sizeof(trailer));
  if (result == S_OK && output_spec->Close() != S_OK) result = E_FAIL;
  return static_cast<int>(result);
}

namespace { void choose_zip_name_encoding(IInArchive *archive, UInt32 items); }

extern "C" int silk_7zip_list_split_zip(const char *archive_path,
                                          SilkZipListedEntry entry_callback,
                                          void *entry_context) {
  if (!archive_path || !entry_callback) return static_cast<int>(E_INVALIDARG);
  const FString native_archive_path = file_system_path(archive_path);
  CInFileStream *input_spec = new CInFileStream;
  CMyComPtr<IInStream> input_stream = input_spec;
  if (!input_spec->Open(native_archive_path)) return static_cast<int>(E_FAIL);

  CMyComPtr<IInArchive> archive;
  HRESULT result = CreateObject(&CLSID_SilkZipFormat, &IID_IInArchive,
                                reinterpret_cast<void **>(&archive));
  if (result != S_OK) return static_cast<int>(result);
  SilkZipOpenCallback *callback_spec = new SilkZipOpenCallback(native_archive_path);
  CMyComPtr<IArchiveOpenCallback> callback = callback_spec;
  result = archive->Open(input_stream, nullptr, callback);
  if (result != S_OK) return static_cast<int>(result);

  UInt32 item_count = 0;
  result = archive->GetNumberOfItems(&item_count);
  if (result == S_OK) choose_zip_name_encoding(archive, item_count);
  for (UInt32 index = 0; result == S_OK && index < item_count; ++index) {
    CPropVariant path_value;
    CPropVariant size_value;
    CPropVariant directory_value;
    CPropVariant encrypted_value;
    result = archive->GetProperty(index, kpidPath, &path_value);
    if (result == S_OK) result = archive->GetProperty(index, kpidSize, &size_value);
    if (result == S_OK) result = archive->GetProperty(index, kpidIsDir, &directory_value);
    if (result == S_OK) result = archive->GetProperty(index, kpidEncrypted, &encrypted_value);
    if (result != S_OK) break;
    if (path_value.vt != VT_BSTR) {
      result = E_FAIL;
      break;
    }

    bool conversion_failed = false;
    AString utf8_path = UnicodeStringToMultiByte(UString(path_value.bstrVal), CP_UTF8, '?', conversion_failed);
    if (conversion_failed) {
      result = E_FAIL;
      break;
    }
    UInt64 size = 0;
    const int size_is_set = ConvertPropVariantToUInt64(size_value, size) ? 1 : 0;
    const int is_directory = directory_value.vt == VT_BOOL && directory_value.boolVal != VARIANT_FALSE;
    const int is_encrypted = encrypted_value.vt == VT_BOOL && encrypted_value.boolVal != VARIANT_FALSE;
    if (entry_callback(utf8_path.Ptr(), size, size_is_set, is_directory, is_encrypted,
                       entry_context) != 0) {
      result = E_ABORT;
      break;
    }
  }
  const HRESULT close_result = archive->Close();
  if (result == S_OK && close_result != S_OK) result = close_result;
  return static_cast<int>(result);
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

STDAPI GetNumberOfFormats(UINT32 *numFormats);
STDAPI GetHandlerProperty2(UInt32 formatIndex, PROPID propID, PROPVARIANT *value);

// Asks what to do with a file that already exists: 0 skip, 1 overwrite, 2 write to `rename_to`
// (a UTF-8 path the callee fills in), 3 cancel the whole extraction.
using SilkConflictCallback = int (*)(const char *path, std::uint64_t old_size, std::int64_t old_modified,
                                     std::uint64_t new_size, std::int64_t new_modified,
                                     char *rename_to, std::uint32_t rename_capacity, void *context);

static std::int64_t filetime_to_unix(const FILETIME &value) {
  const std::uint64_t ticks = (static_cast<std::uint64_t>(value.dwHighDateTime) << 32) | value.dwLowDateTime;
  if (ticks < 116444736000000000ULL) return 0;
  return static_cast<std::int64_t>((ticks - 116444736000000000ULL) / 10000000ULL);
}

struct SilkExtractResult {
  std::uint32_t extracted;
  std::uint32_t skipped;
  std::uint32_t failed;
  std::int32_t first_error;    // NExtract::NOperationResult of the first failed item
  std::int32_t need_password;  // 1 when a password was required but missing
  char format[32];
  char message[256];
};

namespace {

UString lower_extension(const UString &name) {
  const int dot = name.ReverseFind(L'.');
  if (dot < 0) return UString();
  UString ext(name.Ptr() + dot + 1);
  ext.MakeLower_Ascii();
  return ext;
}

bool extension_listed(const UString &list, const UString &ext) {
  if (ext.IsEmpty()) return false;
  UString token;
  for (unsigned i = 0; i <= list.Len(); ++i) {
    if (i == list.Len() || list[i] == L' ') {
      if (token == ext) return true;
      token.Empty();
    } else {
      token += list[i];
    }
  }
  return false;
}

struct OpenedArchive {
  CMyComPtr<IInArchive> archive;
  CMyComPtr<IInArchive> outer;  // keeps a split container alive
  CMyComPtr<IInStream> stream;  // stream the archive was opened on
  AString format;
};

// Tries every registered format: extension matches first, then formats with a
// signature, then the rest. `allow_split` lets a ".001" volume open through the Split handler.
HRESULT open_detected(IInStream *stream, const UString &file_name, IArchiveOpenCallback *callback,
                      bool allow_split, OpenedArchive &out, UInt64 max_start_position = 0) {
  UInt32 count = 0;
  HRESULT result = GetNumberOfFormats(&count);
  if (result != S_OK) return result;
  const UString ext = lower_extension(file_name);

  struct Candidate { UInt32 index; int rank; };
  std::vector<Candidate> candidates;
  for (UInt32 i = 0; i < count; ++i) {
    CPropVariant name, extensions, signature, multi;
    GetHandlerProperty2(i, NArchive::NHandlerPropID::kName, &name);
    GetHandlerProperty2(i, NArchive::NHandlerPropID::kExtension, &extensions);
    GetHandlerProperty2(i, NArchive::NHandlerPropID::kSignature, &signature);
    GetHandlerProperty2(i, NArchive::NHandlerPropID::kMultiSignature, &multi);
    const bool is_split = name.vt == VT_BSTR && UString(name.bstrVal) == L"Split";
    if (is_split && !allow_split) continue;
    int rank = 2;
    if (extensions.vt == VT_BSTR && extension_listed(UString(extensions.bstrVal), ext)) rank = 0;
    else if (signature.vt == VT_BSTR || multi.vt == VT_BSTR) rank = 1;
    if (is_split && rank != 0) continue;  // only for numbered volumes
    candidates.push_back({i, rank});
  }
  std::stable_sort(candidates.begin(), candidates.end(),
                   [](const Candidate &a, const Candidate &b) { return a.rank < b.rank; });

  for (const Candidate &candidate : candidates) {
    CPropVariant class_id, name;
    if (GetHandlerProperty2(candidate.index, NArchive::NHandlerPropID::kClassID, &class_id) != S_OK ||
        class_id.vt != VT_BSTR)
      continue;
    GUID clsid;
    memcpy(&clsid, class_id.bstrVal, sizeof(clsid));
    CMyComPtr<IInArchive> archive;
    if (CreateObject(&clsid, &IID_IInArchive, reinterpret_cast<void **>(&archive)) != S_OK) continue;
    UInt64 position = 0;
    if (stream->Seek(0, STREAM_SEEK_SET, &position) != S_OK) return E_FAIL;
    const UInt64 max_start = max_start_position;
    result = archive->Open(stream, &max_start, callback);
    if (result == E_ABORT) return result;
    if (result != S_OK) continue;
    GetHandlerProperty2(candidate.index, NArchive::NHandlerPropID::kName, &name);
    AString format_name;
    if (name.vt == VT_BSTR) format_name = UnicodeStringToMultiByte(UString(name.bstrVal));
    if (format_name == "Split") {
      CMyComPtr<IInArchiveGetStream> get_stream;
      CMyComPtr<ISequentialInStream> inner;
      if (archive->QueryInterface(IID_IInArchiveGetStream, reinterpret_cast<void **>(&get_stream)) != S_OK ||
          get_stream->GetStream(0, &inner) != S_OK || !inner)
        continue;
      CMyComPtr<IInStream> inner_stream;
      if (inner.QueryInterface(IID_IInStream, &inner_stream) != S_OK) continue;
      UString inner_name = file_name;
      const int dot = inner_name.ReverseFind(L'.');
      if (dot > 0) inner_name.DeleteFrom(static_cast<unsigned>(dot));
      OpenedArchive nested;
      result = open_detected(inner_stream, inner_name, callback, false, nested, max_start_position);
      if (result != S_OK) return result;
      nested.outer = archive;
      out = nested;
      return S_OK;
    }
    out.archive = archive;
    out.stream = stream;
    out.format = format_name;
    return S_OK;
  }
  return S_FALSE;
}

// Zip names without the UTF-8 flag are in some old code page: on Windows the SDK assumes the OEM
// one, which turns UTF-8 names written by many tools into garbage (or names Windows rejects). When
// every name is valid UTF-8, decode them as UTF-8; otherwise use the OEM code page, or elsewhere
// the one that fits the names (zip_names.cpp).
void choose_zip_name_encoding(IInArchive *archive, UInt32 items) {
  CMyComPtr<ISetProperties> setter;
  if (archive->QueryInterface(IID_ISetProperties, reinterpret_cast<void **>(&setter)) != S_OK ||
      !setter)
    return;
  const auto set_code_page = [&](UInt32 code_page) {
    const wchar_t *names[] = {L"cp"};
    NWindows::NCOM::CPropVariant value;
    value = code_page;
    PROPVARIANT variant = value;
    return setter->SetProperties(names, &variant, 1) == S_OK;
  };
#ifdef _WIN32
  if (!set_code_page(65001)) return;
  bool non_ascii = false;
  bool valid = true;
  for (UInt32 i = 0; i < items && valid; ++i) {
    CPropVariant path;
    if (archive->GetProperty(i, kpidPath, &path) != S_OK || path.vt != VT_BSTR) continue;
    for (const wchar_t *c = path.bstrVal; *c; ++c) {
      // A byte that is not UTF-8 comes back as U+EF80..U+EFFF (7-Zip keeps it so it can be
      // restored), or as U+FFFD.
      if (*c == 0xFFFD || (*c >= 0xEF80 && *c <= 0xEFFF)) { valid = false; break; }
      if (*c > 0x7F) non_ascii = true;
    }
  }
  if (valid && non_ascii) return;
  set_code_page(CP_OEMCP);
#else
  if (!set_code_page(kSilkCollectNames)) return;
  std::vector<std::string> names;
  silk_collect_zip_names(&names);
  for (UInt32 i = 0; i < items; ++i) {
    CPropVariant path;
    archive->GetProperty(i, kpidPath, &path);
  }
  silk_collect_zip_names(nullptr);
  set_code_page(silk_zip_code_page(names));
#endif
}


// Normalises an archive path for comparison with a selection.
static UString normalize_archive_path(const UString &path) {
  UString result;
  for (unsigned i = 0; i < path.Len(); ++i) result += static_cast<wchar_t>(path[i] == L'\\' ? L'/' : path[i]);
  while (result.Len() > 0 && result.Back() == L'/') result.DeleteBack();
  while (result.Len() >= 2 && result[0] == L'.' && result[1] == L'/') result.DeleteFrontal(2);
  return result;
}

// Length of the selection that contains `path`, or -1. A selection matches itself and
// everything below it.
static int selection_index(const std::vector<UString> &selections, const UString &path) {
  const UString normalized = normalize_archive_path(path);
  for (size_t i = 0; i < selections.size(); ++i) {
    const UString &selection = selections[i];
    if (normalized == selection) return static_cast<int>(i);
    if (normalized.Len() > selection.Len() && normalized[selection.Len()] == L'/' &&
        normalized.IsPrefixedBy(selection.Ptr()))
      return static_cast<int>(i);
  }
  return -1;
}

// State shared by the workers of a parallel extraction. `lock` also serialises the caller's
// progress and conflict callbacks, which are not written to be re-entered.
struct SharedExtract {
  std::mutex lock;
  std::mutex folders;
  std::atomic<bool> abort{false};
  UInt64 total = 0;
  UInt64 completed = 0;
  UInt32 done = 0;
};

class SilkExtractCallback final : public IArchiveExtractCallback,
                                  public ICryptoGetTextPassword,
                                  public CMyUnknownImp {
  Z7_COM_UNKNOWN_IMP_2(IArchiveExtractCallback, ICryptoGetTextPassword)

 public:
  SilkExtractCallback(IInArchive *archive, FString destination, UString fallback_name,
                      UString password, bool overwrite, UInt32 total_items,
                      SilkZipProgress progress, void *progress_context, SilkExtractResult *result,
                      SilkConflictCallback conflict = nullptr, void *conflict_context = nullptr)
      : conflict_(conflict), conflict_context_(conflict_context),
        archive_(archive), destination_(std::move(destination)),
        fallback_name_(std::move(fallback_name)), password_(std::move(password)),
        overwrite_(overwrite), total_items_(total_items), progress_(progress),
        progress_context_(progress_context), result_(result) {}

  // Normalised ("/" separators, no trailing slash) archive paths chosen for extraction.
  std::vector<UString> selections;
  bool test_only = false;
  SharedExtract *shared = nullptr;
  // Receives the archive path of the entry being written, before each progress report.
  char *current_name = nullptr;
  std::uint32_t current_name_size = 0;

  // A worker extracts one batch after another; `completed` starts at zero in each.
  void begin_batch() {
    reported_ = 0;
    completed_ = 0;
  }
  void end_batch(UInt64 size) {
    std::lock_guard<std::mutex> guard(shared->lock);
    if (size > reported_) shared->completed += size - reported_;
    reported_ = size;
  }

  Z7_COM7F_IMF(SetTotal(UInt64 total)) { total_ = total; return S_OK; }

  Z7_COM7F_IMF(SetCompleted(const UInt64 *completed)) {
    completed_ = completed ? *completed : 0;
    return report(false);
  }

  Z7_COM7F_IMF(GetStream(UInt32 index, ISequentialOutStream **stream, Int32 mode)) {
    *stream = nullptr;
    current_.Empty();
    out_spec_ = nullptr;
    out_stream_.Release();
    skipped_item_ = false;
    is_dir_ = false;
    if (test_only) {
      // Integrity test: no output stream, the data is only decoded and checked.
      CPropVariant dir_value;
      archive_->GetProperty(index, kpidIsDir, &dir_value);
      skipped_item_ = dir_value.vt == VT_BOOL && dir_value.boolVal != VARIANT_FALSE;
      return S_OK;
    }
    if (shared && shared->abort) return E_ABORT;
    if (mode != NArchive::NExtract::NAskMode::kExtract) {
      skipped_item_ = true;
      return S_OK;
    }

    CPropVariant path_value, dir_value, posix_value, attrib_value, time_value;
    archive_->GetProperty(index, kpidPath, &path_value);
    archive_->GetProperty(index, kpidIsDir, &dir_value);
    archive_->GetProperty(index, kpidPosixAttrib, &posix_value);
    archive_->GetProperty(index, kpidAttrib, &attrib_value);
    archive_->GetProperty(index, kpidMTime, &time_value);
    const bool is_dir = dir_value.vt == VT_BOOL && dir_value.boolVal != VARIANT_FALSE;

    const UString path = target_name(path_value);
    FString full;
    if (!safe_target(path, full)) {
      fail("unsafe_path");
      skipped_item_ = true;
      ++result_->failed;
      return S_OK;
    }
    if (current_name) name_ = UnicodeStringToMultiByte(normalize_archive_path(path), CP_UTF8);
    const UInt32 posix = posix_value.vt == VT_UI4 ? posix_value.ulVal : 0;
    const UInt32 attrib = attrib_value.vt == VT_UI4 ? attrib_value.ulVal : 0;
    if (((posix >> 16) & 0170000) == 0120000 || (posix & 0170000) == 0120000 ||
        (attrib & 0x400) != 0) {  // symlink / reparse point
      skipped_item_ = true;
      ++result_->skipped;
      return S_OK;
    }
    if (is_dir) {
      create_folders(full);
      is_dir_ = true;
      return S_OK;
    }
    const int separator = NWindows::NFile::NName::FindSepar(full.Ptr());
    (void)separator;
    int last = -1;
    for (unsigned i = 0; i < full.Len(); ++i)
      if (IS_PATH_SEPAR(full[i])) last = static_cast<int>(i);
    if (last > 0) {
      // Neighbouring entries usually share their folder: create it only when it changes.
      const FString parent = full.Left(static_cast<unsigned>(last));
      if (parent != last_parent_ && create_folders(parent)) last_parent_ = parent;
    }
    NWindows::NFile::NFind::CFileInfo info;
    if (info.Find(full)) {
      if (conflict_ && !info.IsDir()) {
        CPropVariant size_value;
        archive_->GetProperty(index, kpidSize, &size_value);
        const std::uint64_t new_size = size_value.vt == VT_UI8 ? size_value.uhVal.QuadPart : 0;
        const std::int64_t new_modified = time_value.vt == VT_FILETIME ? filetime_to_unix(time_value.filetime) : 0;
        FILETIME old_time{};
#ifdef _WIN32
        old_time = info.MTime;
#else
        FiTime_To_FILETIME(info.MTime, old_time);
#endif
        AString utf8_full = UnicodeStringToMultiByte(fs2us(full), CP_UTF8);
        char rename_to[4096] = {0};
        int answer;
        {
          std::unique_lock<std::mutex> guard;
          if (shared) guard = std::unique_lock<std::mutex>(shared->lock);
          if (shared && shared->abort) return E_ABORT;
          answer = conflict_(utf8_full.Ptr(), info.Size, filetime_to_unix(old_time), new_size, new_modified,
                             rename_to, sizeof(rename_to), conflict_context_);
          if (answer == 3 && shared) shared->abort = true;
        }
        if (answer == 3) return E_ABORT;
        if (answer == 2 && rename_to[0] != 0) {
          full = file_system_path(rename_to);
        } else if (answer != 1) {
          skipped_item_ = true;
          ++result_->skipped;
          return S_OK;
        }
      } else if (!overwrite_) {
        skipped_item_ = true;
        ++result_->skipped;
        return S_OK;
      }
    }
    out_spec_ = new COutFileStream;
    out_stream_ = out_spec_;
    if (!out_spec_->Create_ALWAYS(full)) {
      out_stream_.Release();
      out_spec_ = nullptr;
      fail("create_failed");
      skipped_item_ = true;
      ++result_->failed;
      return S_OK;
    }
    current_ = full;
    if (time_value.vt == VT_FILETIME) {
      modified_ = time_value.filetime;
      has_time_ = true;
    } else {
      has_time_ = false;
    }
    CMyComPtr<ISequentialOutStream> handed = out_stream_;
    *stream = handed.Detach();
    return S_OK;
  }

  Z7_COM7F_IMF(PrepareOperation(Int32)) { return S_OK; }

  Z7_COM7F_IMF(SetOperationResult(Int32 op_result)) {
    if (out_spec_) {
      if (has_time_) {
        CFiTime modified_time;
#ifdef _WIN32
        modified_time = modified_;
        const bool converted = true;
#else
        const bool converted = FILETIME_To_timespec(modified_, modified_time);
#endif
        if (converted) out_spec_->SetMTime(&modified_time);
      }
      out_spec_->Close();
      out_spec_ = nullptr;
      out_stream_.Release();
    }
    if (!skipped_item_) {
      if (op_result == NArchive::NExtract::NOperationResult::kOK) {
        ++result_->extracted;
      } else {
        ++result_->failed;
        if (result_->first_error == 0) result_->first_error = op_result;
        if (!current_.IsEmpty()) NWindows::NFile::NDir::DeleteFileAlways(current_);
      }
    }
    return report(true);
  }

  Z7_COM7F_IMF(CryptoGetTextPassword(BSTR *value)) {
    if (!value) return E_INVALIDARG;
    *value = nullptr;
    if (password_.IsEmpty()) {
      result_->need_password = 1;
      if (shared) shared->abort = true;
      return E_ABORT;
    }
    return StringToBstr(password_, value);
  }

 public:
  // The path an entry is written to, relative to the destination.
  UString target_name(const PROPVARIANT &value) const {
    UString path = value.vt == VT_BSTR ? UString(value.bstrVal) : fallback_name_;
    if (path.IsEmpty()) path = fallback_name_;
    if (!selections.empty()) path = relative_to_selection(path);
    return path;
  }

 private:
  // CreateComplexDir gives up when another thread creates one of the levels first, so
  // parallel workers take turns.
  bool create_folders(const FString &path) {
    std::unique_lock<std::mutex> guard;
    if (shared) guard = std::unique_lock<std::mutex>(shared->folders);
    return NWindows::NFile::NDir::CreateComplexDir(path);
  }

  HRESULT report(bool item_done) {
    if (!shared) {
      if (item_done) ++done_;
      publish_name();
      if (progress_ && progress_(completed_, total_, done_, total_items_, progress_context_)) return E_ABORT;
      return S_OK;
    }
    std::lock_guard<std::mutex> guard(shared->lock);
    if (item_done) {
      ++shared->done;
    } else if (completed_ > reported_) {
      shared->completed += completed_ - reported_;
      reported_ = completed_;
    }
    if (shared->abort) return E_ABORT;
    publish_name();
    if (progress_ && progress_(shared->completed, shared->total, shared->done, total_items_, progress_context_)) {
      shared->abort = true;
      return E_ABORT;
    }
    return S_OK;
  }

  // Parallel workers call this while holding the lock that also covers the progress callback.
  void publish_name() {
    if (!current_name || current_name_size == 0 || name_.IsEmpty()) return;
    strncpy(current_name, name_.Ptr(), current_name_size - 1);
    current_name[current_name_size - 1] = 0;
  }

  // Drops the parent folders of the matching selection so "a/b/c/x" selected via "a/b/c"
  // is written as "c/x".
  UString relative_to_selection(const UString &path) const {
    const UString normalized = normalize_archive_path(path);
    const int index = selection_index(selections, path);
    if (index < 0) return normalized;
    const UString &selection = selections[static_cast<size_t>(index)];
    const int slash = selection.ReverseFind(L'/');
    if (slash < 0) return normalized;
    return UString(normalized.Ptr(static_cast<unsigned>(slash) + 1));
  }

  void fail(const char *message) {
    if (result_->message[0] == 0) strncpy(result_->message, message, sizeof(result_->message) - 1);
  }

  // Joins `path` below the destination; rejects absolute paths, drive letters and "..".
  bool safe_target(const UString &path, FString &out) {
    FString result = destination_;
    UString part;
    bool any = false;
    for (unsigned i = 0; i <= path.Len(); ++i) {
      if (i == path.Len() || path[i] == L'/' || path[i] == L'\\') {
        if (part == L"..") return false;
        if (!part.IsEmpty() && part != L".") {
          if (part.Find(L':') >= 0) return false;
          result += FCHAR_PATH_SEPARATOR;
          result += us2fs(part);
          any = true;
        } else if (i == 0 && path.Len() > 0) {
          return false;  // absolute path
        }
        part.Empty();
      } else if (path[i] == 0) {
        return false;
      } else {
        part += path[i];
      }
    }
    out = result;
    return any;
  }

  IInArchive *archive_;
  FString destination_;
  UString fallback_name_;
  UString password_;
  SilkConflictCallback conflict_ = nullptr;
  void *conflict_context_ = nullptr;
  bool overwrite_;
  UInt32 total_items_;
  SilkZipProgress progress_;
  void *progress_context_;
  SilkExtractResult *result_;
  FString current_;
  AString name_;
  COutFileStream *out_spec_ = nullptr;
  CMyComPtr<ISequentialOutStream> out_stream_;
  FILETIME modified_{};
  bool has_time_ = false;
  bool is_dir_ = false;
  bool skipped_item_ = false;
  UInt64 total_ = 0;
  UInt64 completed_ = 0;
  UInt32 done_ = 0;
  UInt64 reported_ = 0;
  FString last_parent_;
};

// A run of neighbouring entries that one worker extracts in one call.
struct ExtractBatch {
  std::vector<UInt32> indices;
  UInt64 size = 0;
};

// Used for ZIP creation too.
// Half of the logical processors, which is the number of physical cores on a CPU with
// simultaneous multithreading, but at least 2 and at most 8. Measured on a 4-core, 8-thread
// laptop with the virus scanner excluded (11 GB, 121,628 files): 2 threads 134 s, 4 threads 86 s,
// 8 threads 125 s. With the scanner active it used most of the CPU and the times were far longer.
// The upper limit is not measured on CPUs with more than 8 cores.
unsigned extract_thread_count() {
  const unsigned logical = std::thread::hardware_concurrency();
  if (logical < 2) return 1;
  return (std::max)(2u, (std::min)(logical / 2, 8u));
}

constexpr size_t kBatchItems = 64;
constexpr UInt64 kBatchBytes = 16ULL << 20;

// Splits the work into batches, or returns false when the entries must be written in archive
// order: two of them name the same file, or one could collide with a renamed copy of another.
bool plan_batches(IInArchive *archive, const std::vector<UInt32> &indices, UInt32 items,
                  const SilkExtractCallback &names, std::vector<ExtractBatch> &batches, UInt64 &total) {
  const UInt32 count = indices.empty() ? items : static_cast<UInt32>(indices.size());
  std::unordered_set<std::wstring> seen;
  seen.reserve(count);
  std::vector<std::wstring> numbered;  // "a (2).txt" recorded as "a.txt"
  ExtractBatch batch;
  total = 0;
  for (UInt32 n = 0; n < count; ++n) {
    const UInt32 index = indices.empty() ? n : indices[n];
    CPropVariant path, dir, size_value;
    if (archive->GetProperty(index, kpidPath, &path) != S_OK ||
        archive->GetProperty(index, kpidIsDir, &dir) != S_OK ||
        archive->GetProperty(index, kpidSize, &size_value) != S_OK)
      return false;
    if (!(dir.vt == VT_BOOL && dir.boolVal != VARIANT_FALSE)) {
      const UString name = normalize_archive_path(names.target_name(path));
      std::wstring key(name.Ptr(), name.Len());
      for (wchar_t &c : key) c = static_cast<wchar_t>(std::towlower(c));
      // Windows drops trailing dots and spaces, so such names can alias each other.
      for (size_t i = 0; i < key.size(); ++i)
        if ((key[i] == L'.' || key[i] == L' ') && (i + 1 == key.size() || key[i + 1] == L'/')) return false;
      const size_t slash = key.rfind(L'/');
      size_t dot = key.rfind(L'.');
      if (dot == std::wstring::npos || (slash != std::wstring::npos && dot < slash)) dot = key.size();
      if (dot > 0 && key[dot - 1] == L')') {
        size_t digit = dot - 1;
        while (digit > 0 && key[digit - 1] >= L'0' && key[digit - 1] <= L'9') --digit;
        if (digit < dot - 1 && digit >= 2 && key[digit - 1] == L'(' && key[digit - 2] == L' ')
          numbered.push_back(key.substr(0, digit - 2) + key.substr(dot));
      }
      if (!seen.insert(std::move(key)).second) return false;
    }
    UInt64 size = 0;
    ConvertPropVariantToUInt64(size_value, size);
    batch.indices.push_back(index);
    batch.size += size;
    total += size;
    if (batch.indices.size() >= kBatchItems || batch.size >= kBatchBytes) {
      batches.push_back(std::move(batch));
      batch = ExtractBatch();
    }
  }
  if (!batch.indices.empty()) batches.push_back(std::move(batch));
  for (const std::wstring &original : numbered)
    if (seen.count(original)) return false;
  return true;
}

}  // namespace

// Extracts every item of `archive_path` into `output_dir`. Detects the format,
// handles numbered split volumes (.001) and encrypted headers/data.
extern "C" int silk_7zip_extract(const char *archive_path, const char *output_dir,
                                  const char *password, int overwrite, int test_only,
                                  const char *const *only, std::uint32_t only_count,
                                  SilkZipProgress progress, void *progress_context,
                                  int salvage, SilkConflictCallback conflict, void *conflict_context,
                                  SilkExtractResult *out, char *current_name,
                                  std::uint32_t current_name_size) {
  if (!archive_path || !output_dir || !out) return static_cast<int>(E_INVALIDARG);
  memset(out, 0, sizeof(*out));
  static std::once_flag crc_initialized;
  std::call_once(crc_initialized, CrcGenerateTable);

  const FString native_archive = file_system_path(archive_path);
  FString destination = file_system_path(output_dir);
  while (destination.Len() > 1 && IS_PATH_SEPAR(destination.Back())) destination.DeleteBack();
  if (!test_only) NWindows::NFile::NDir::CreateComplexDir(destination);

  CInFileStream *input_spec = new CInFileStream;
  CMyComPtr<IInStream> input = input_spec;
  if (!input_spec->Open(native_archive)) return static_cast<int>(E_FAIL);
  SilkZipOpenCallback *open_spec = new SilkZipOpenCallback(native_archive);
  CMyComPtr<IArchiveOpenCallback> open_callback = open_spec;
  open_spec->password = from_utf8(password ? password : "");

  int separator = -1;
  for (unsigned i = 0; i < native_archive.Len(); ++i)
    if (IS_PATH_SEPAR(native_archive[i])) separator = static_cast<int>(i);
  UString file_name = fs2us(FString(native_archive.Ptr() + (separator >= 0 ? separator + 1 : 0)));
  OpenedArchive opened;
  // Repair mode also accepts an archive that starts after other bytes (the first 64 MB are searched).
  HRESULT result = open_detected(input, file_name, open_callback, true, opened, salvage ? (64ULL << 20) : 0);
  if (open_spec->password_failed(result)) out->need_password = 1;
  if (result != S_OK) return static_cast<int>(result);
  strncpy(out->format, opened.format.Ptr(), sizeof(out->format) - 1);

  UInt32 items = 0;
  result = opened.archive->GetNumberOfItems(&items);
  if (result != S_OK) return static_cast<int>(result);
  if (opened.format.IsEqualTo_Ascii_NoCase("zip")) choose_zip_name_encoding(opened.archive, items);
  UString fallback = file_name;
  const int dot = fallback.ReverseFind(L'.');
  if (dot > 0) fallback.DeleteFrom(static_cast<unsigned>(dot));
  if (fallback.IsEmpty()) fallback = L"extracted";

  std::vector<UString> selections;
  for (std::uint32_t i = 0; i < only_count; ++i) {
    UString selection = normalize_archive_path(from_utf8(only[i]));
    if (!selection.IsEmpty()) selections.push_back(selection);
  }
  std::vector<UInt32> indices;
  if (only_count > 0) {
    for (UInt32 i = 0; i < items; ++i) {
      CPropVariant path;
      if (opened.archive->GetProperty(i, kpidPath, &path) != S_OK || path.vt != VT_BSTR) continue;
      if (selection_index(selections, UString(path.bstrVal)) >= 0) indices.push_back(i);
    }
    if (indices.empty()) {
      strncpy(out->message, "no_match", sizeof(out->message) - 1);
      opened.archive->Close();
      return 0;
    }
  }

  SilkExtractCallback *callback_spec = new SilkExtractCallback(
      opened.archive, destination, fallback, from_utf8(password ? password : ""),
      overwrite != 0, only_count > 0 ? static_cast<UInt32>(indices.size()) : items, progress,
      progress_context, out, conflict, conflict_context);
  callback_spec->selections = selections;
  callback_spec->test_only = test_only != 0;
  callback_spec->current_name = current_name;
  callback_spec->current_name_size = current_name_size;
  CMyComPtr<IArchiveExtractCallback> callback = callback_spec;

  // ZIP entries are compressed independently, so several threads, each with its own reader,
  // can extract them. This mostly hides the per-file cost of creating many small files.
  const unsigned cores = extract_thread_count();
  if (!salvage && cores > 1 && opened.format.IsEqualTo_Ascii_NoCase("zip")) {
    std::vector<ExtractBatch> batches;
    SharedExtract shared;
    if (plan_batches(opened.archive, indices, items, *callback_spec, batches, shared.total) &&
        batches.size() > 1) {
      opened.archive->Close();
      const unsigned threads = (std::min)(cores, static_cast<unsigned>(batches.size()));
      const UInt32 total_items = only_count > 0 ? static_cast<UInt32>(indices.size()) : items;
      const UString secret = from_utf8(password ? password : "");
      std::atomic<size_t> next{0};
      std::vector<SilkExtractResult> results(threads);  // value-initialised
      std::vector<HRESULT> codes(threads, S_OK);

      auto work = [&](unsigned worker) {
        try {
          CInFileStream *stream_spec = new CInFileStream;
          CMyComPtr<IInStream> stream = stream_spec;
          HRESULT code = stream_spec->Open(native_archive) ? S_OK : E_FAIL;
          SilkZipOpenCallback *opener_spec = new SilkZipOpenCallback(native_archive);
          CMyComPtr<IArchiveOpenCallback> opener = opener_spec;
          opener_spec->password = secret;
          OpenedArchive own;
          if (code == S_OK) code = open_detected(stream, file_name, opener, true, own);
          if (code != S_OK) {
            codes[worker] = code;
            shared.abort = true;
            return;
          }
          UInt32 own_items = 0;
          if (own.archive->GetNumberOfItems(&own_items) == S_OK) choose_zip_name_encoding(own.archive, own_items);
          SilkExtractCallback *extract_spec = new SilkExtractCallback(
              own.archive, destination, fallback, secret, overwrite != 0, total_items, progress,
              progress_context, &results[worker], conflict, conflict_context);
          CMyComPtr<IArchiveExtractCallback> extract = extract_spec;
          extract_spec->selections = selections;
          extract_spec->test_only = test_only != 0;
          extract_spec->shared = &shared;
          extract_spec->current_name = current_name;
          extract_spec->current_name_size = current_name_size;
          while (!shared.abort) {
            const size_t at = next.fetch_add(1);
            if (at >= batches.size()) break;
            extract_spec->begin_batch();
            code = own.archive->Extract(batches[at].indices.data(),
                                        static_cast<UInt32>(batches[at].indices.size()),
                                        test_only ? 1 : 0, extract);
            if (code != S_OK) {
              codes[worker] = code;
              shared.abort = true;
              break;
            }
            extract_spec->end_batch(batches[at].size);
          }
          own.archive->Close();
        } catch (...) {
          codes[worker] = E_OUTOFMEMORY;
          shared.abort = true;
        }
      };

      std::vector<std::thread> workers;
      try {
        for (unsigned worker = 1; worker < threads; ++worker) workers.emplace_back(work, worker);
      } catch (const std::system_error &) {
        // The threads that did start, and this one, still finish all batches.
      }
      work(0);
      for (std::thread &thread : workers) thread.join();

      for (const SilkExtractResult &part : results) {
        out->extracted += part.extracted;
        out->skipped += part.skipped;
        out->failed += part.failed;
        if (out->first_error == 0) out->first_error = part.first_error;
        if (part.need_password) out->need_password = 1;
        if (out->message[0] == 0) memcpy(out->message, part.message, sizeof(out->message));
      }
      HRESULT outcome = S_OK;
      for (const HRESULT code : codes)
        if (code != S_OK && (outcome == S_OK || outcome == E_ABORT)) outcome = code;
      return static_cast<int>(outcome);
    }
  }

  result = opened.archive->Extract(indices.empty() ? nullptr : indices.data(),
                                   indices.empty() ? static_cast<UInt32>(-1)
                                                   : static_cast<UInt32>(indices.size()),
                                   test_only ? 1 : 0, callback);
  opened.archive->Close();
  return static_cast<int>(result);
}

// Per-entry details the libarchive listing does not have: compressed size, modification time,
// CRC, method and attributes. Called once per item; a non-zero return stops the listing.
typedef int (*SilkArchiveDetailCallback)(const char *path, std::uint64_t packed_size, int packed_set,
                                         std::int64_t modified, int modified_set, std::uint32_t crc,
                                         int crc_set, const char *method, std::uint32_t attributes,
                                         int attributes_set, void *context);

extern "C" int silk_7zip_list_details(const char *archive_path, SilkArchiveDetailCallback callback,
                                       void *context) {
  if (!archive_path || !callback) return static_cast<int>(E_INVALIDARG);
  const FString native_archive = file_system_path(archive_path);
  CInFileStream *input_spec = new CInFileStream;
  CMyComPtr<IInStream> input = input_spec;
  if (!input_spec->Open(native_archive)) return static_cast<int>(E_FAIL);
  SilkZipOpenCallback *open_spec = new SilkZipOpenCallback(native_archive);
  CMyComPtr<IArchiveOpenCallback> open_callback = open_spec;

  int separator = -1;
  for (unsigned i = 0; i < native_archive.Len(); ++i)
    if (IS_PATH_SEPAR(native_archive[i])) separator = static_cast<int>(i);
  UString file_name = fs2us(FString(native_archive.Ptr() + (separator >= 0 ? separator + 1 : 0)));
  OpenedArchive opened;
  HRESULT result = open_detected(input, file_name, open_callback, true, opened);
  if (result != S_OK) return static_cast<int>(result);

  UInt32 items = 0;
  result = opened.archive->GetNumberOfItems(&items);
  if (result != S_OK) {
    opened.archive->Close();
    return static_cast<int>(result);
  }
  if (opened.format.IsEqualTo_Ascii_NoCase("zip")) choose_zip_name_encoding(opened.archive, items);
  for (UInt32 index = 0; index < items; ++index) {
    CPropVariant path, packed, modified, crc, method, attributes;
    if (opened.archive->GetProperty(index, kpidPath, &path) != S_OK || path.vt != VT_BSTR) continue;
    opened.archive->GetProperty(index, kpidPackSize, &packed);
    opened.archive->GetProperty(index, kpidMTime, &modified);
    opened.archive->GetProperty(index, kpidCRC, &crc);
    opened.archive->GetProperty(index, kpidMethod, &method);
    opened.archive->GetProperty(index, kpidAttrib, &attributes);

    bool failed = false;
    AString utf8_path = UnicodeStringToMultiByte(UString(path.bstrVal), CP_UTF8, '?', failed);
    if (failed) continue;
    AString utf8_method;
    if (method.vt == VT_BSTR) utf8_method = UnicodeStringToMultiByte(UString(method.bstrVal), CP_UTF8, '?', failed);

    UInt64 packed_size = 0;
    const int packed_set = ConvertPropVariantToUInt64(packed, packed_size) ? 1 : 0;
    std::int64_t unix_time = 0;
    int modified_set = 0;
    if (modified.vt == VT_FILETIME) {
      const UInt64 ticks = (static_cast<UInt64>(modified.filetime.dwHighDateTime) << 32) | modified.filetime.dwLowDateTime;
      unix_time = static_cast<std::int64_t>(ticks / 10000000ULL) - 11644473600LL;
      modified_set = 1;
    }
    const int crc_set = crc.vt == VT_UI4 ? 1 : 0;
    const int attributes_set = attributes.vt == VT_UI4 ? 1 : 0;
    if (callback(utf8_path.Ptr(), packed_size, packed_set, unix_time, modified_set,
                 crc_set ? crc.ulVal : 0, crc_set, utf8_method.Ptr(),
                 attributes_set ? attributes.ulVal : 0, attributes_set, context) != 0) {
      result = E_ABORT;
      break;
    }
  }
  opened.archive->Close();
  return static_cast<int>(result);
}

namespace {
// Update of an existing archive: kept entries are copied as they are (newData = 0) and the
// added ones are written with the same item/stream logic as archive creation.
class SilkUpdateCallback final : public IArchiveUpdateCallback2,
                                 public ICryptoGetTextPassword2,
                                 public CMyUnknownImp {
  Z7_COM_UNKNOWN_IMP_2(IArchiveUpdateCallback2, ICryptoGetTextPassword2)

 public:
  SilkUpdateCallback(IInArchive *archive, std::vector<UInt32> kept,
                     std::vector<UString> kept_new_paths, std::vector<bool> kept_renamed,
                     std::vector<ZipItem> *added, UString password, SilkZipProgress progress,
                     void *progress_context)
      : archive_(archive), kept_(std::move(kept)), kept_new_paths_(std::move(kept_new_paths)),
        kept_renamed_(std::move(kept_renamed)), added_(added), password_(password),
        progress_(progress), progress_context_(progress_context) {
    inner_spec_ = new SilkZipUpdateCallback(added_, password_, 0, nullptr, nullptr, nullptr);
    inner_ = inner_spec_;
  }

  UInt32 total_items() const { return static_cast<UInt32>(kept_.size() + added_->size()); }

  Z7_COM7F_IMF(SetTotal(UInt64 total)) { total_ = total; return S_OK; }

  Z7_COM7F_IMF(SetCompleted(const UInt64 *completed)) {
    completed_ = completed ? *completed : 0;
    if (progress_ && progress_(completed_, total_, done_, total_items(), progress_context_))
      return E_ABORT;
    return S_OK;
  }

  Z7_COM7F_IMF(GetUpdateItemInfo(UInt32 index, Int32 *new_data, Int32 *new_properties,
                                 UInt32 *index_in_archive)) {
    if (index < kept_.size()) {
      if (new_data) *new_data = 0;
      if (new_properties) *new_properties = kept_renamed_[index] ? 1 : 0;
      if (index_in_archive) *index_in_archive = kept_[index];
      return S_OK;
    }
    if (new_data) *new_data = 1;
    if (new_properties) *new_properties = 1;
    if (index_in_archive) *index_in_archive = static_cast<UInt32>(-1);
    return S_OK;
  }

  Z7_COM7F_IMF(GetProperty(UInt32 index, PROPID property, PROPVARIANT *value)) {
    if (index < kept_.size()) {
      if (!value) return E_INVALIDARG;
      // Only renamed entries are asked for properties: the new path, everything else as stored.
      if (property == kpidIsAnti) {
        CPropVariant anti;
        anti = false;
        anti.Detach(value);
        return S_OK;
      }
      if (property == kpidPath) {
        CPropVariant path;
        path = kept_new_paths_[index];
        path.Detach(value);
        return S_OK;
      }
      return archive_->GetProperty(kept_[index], property, value);
    }
    return inner_->GetProperty(index - static_cast<UInt32>(kept_.size()), property, value);
  }

  Z7_COM7F_IMF(GetStream(UInt32 index, ISequentialInStream **stream)) {
    if (index < kept_.size()) {
      if (stream) *stream = nullptr;
      return S_OK;
    }
    return inner_->GetStream(index - static_cast<UInt32>(kept_.size()), stream);
  }

  Z7_COM7F_IMF(SetOperationResult(Int32 result)) {
    if (result != 0) return E_FAIL;
    ++done_;
    if (progress_ && progress_(completed_, total_, done_, total_items(), progress_context_))
      return E_ABORT;
    return S_OK;
  }

  Z7_COM7F_IMF(GetVolumeSize(UInt32, UInt64 *)) { return S_FALSE; }
  Z7_COM7F_IMF(GetVolumeStream(UInt32, ISequentialOutStream **)) { return E_NOTIMPL; }

  Z7_COM7F_IMF(CryptoGetTextPassword2(Int32 *password_is_defined, BSTR *password)) {
    if (!password_is_defined || !password) return E_INVALIDARG;
    *password_is_defined = password_.IsEmpty() ? 0 : 1;
    *password = nullptr;
    if (password_.IsEmpty()) return S_OK;
    return StringToBstr(password_, password);
  }

 private:
  IInArchive *archive_;
  std::vector<UInt32> kept_;
  std::vector<UString> kept_new_paths_;
  std::vector<bool> kept_renamed_;
  std::vector<ZipItem> *added_;
  UString password_;
  SilkZipUpdateCallback *inner_spec_ = nullptr;
  CMyComPtr<IArchiveUpdateCallback2> inner_;
  SilkZipProgress progress_;
  void *progress_context_;
  UInt64 total_ = 0;
  UInt64 completed_ = 0;
  UInt32 done_ = 0;
};
}  // namespace

// Rewrites `archive_path` into `output_path`. `change_kinds[i]` (0 = delete, 1 = rename from
// `change_from[i]` to `change_to[i]`) are applied to the existing entries in order, a folder path
// covering everything below it; then the `adds` (already in their final paths) are appended.
// Supports zip, 7z and tar. message codes: "unsupported_format", "duplicate" (two entries end up
// with the same path), "no_match" (nothing changed).
extern "C" int silk_7zip_update_archive(const char *archive_path, const char *output_path,
                                         const char *password, const int *change_kinds,
                                         const char *const *change_from, const char *const *change_to,
                                         std::uint32_t change_count, const SilkZipSdkInput *adds,
                                         std::uint32_t add_count, SilkZipProgress progress,
                                         void *progress_context, SilkExtractResult *out) {
  if (!archive_path || !output_path || !out || (change_count == 0 && add_count == 0) ||
      (add_count != 0 && !adds) || (change_count != 0 && (!change_kinds || !change_from)))
    return static_cast<int>(E_INVALIDARG);
  memset(out, 0, sizeof(*out));
  static std::once_flag crc_initialized;
  std::call_once(crc_initialized, CrcGenerateTable);

  const FString native_archive = file_system_path(archive_path);
  CInFileStream *input_spec = new CInFileStream;
  CMyComPtr<IInStream> input = input_spec;
  if (!input_spec->Open(native_archive)) return static_cast<int>(E_FAIL);
  SilkZipOpenCallback *open_spec = new SilkZipOpenCallback(native_archive);
  CMyComPtr<IArchiveOpenCallback> open_callback = open_spec;
  open_spec->password = from_utf8(password ? password : "");

  int separator = -1;
  for (unsigned i = 0; i < native_archive.Len(); ++i)
    if (IS_PATH_SEPAR(native_archive[i])) separator = static_cast<int>(i);
  UString file_name = fs2us(FString(native_archive.Ptr() + (separator >= 0 ? separator + 1 : 0)));
  OpenedArchive opened;
  HRESULT result = open_detected(input, file_name, open_callback, false, opened);
  if (open_spec->password_failed(result)) out->need_password = 1;
  if (result != S_OK) return static_cast<int>(result);
  strncpy(out->format, opened.format.Ptr(), sizeof(out->format) - 1);
  AString format = opened.format;
  format.MakeLower_Ascii();
  if (format != "zip" && format != "7z" && format != "tar") {
    strncpy(out->message, "unsupported_format", sizeof(out->message) - 1);
    opened.archive->Close();
    return 0;
  }

  UInt32 items = 0;
  result = opened.archive->GetNumberOfItems(&items);
  if (result != S_OK) return static_cast<int>(result);
  if (format == "zip") choose_zip_name_encoding(opened.archive, items);

  struct Change { int kind; UString from; UString to; };
  std::vector<Change> changes;
  for (std::uint32_t i = 0; i < change_count; ++i) {
    UString from = normalize_archive_path(from_utf8(change_from[i]));
    UString to = change_kinds[i] == 1 && change_to && change_to[i]
                     ? normalize_archive_path(from_utf8(change_to[i])) : UString();
    if (from.IsEmpty() || (change_kinds[i] == 1 && to.IsEmpty())) return static_cast<int>(E_INVALIDARG);
    changes.push_back(Change{change_kinds[i], from, to});
  }
  std::vector<UInt32> kept;
  std::vector<UString> kept_new_paths;
  std::vector<bool> kept_renamed;
  std::vector<UString> kept_paths;
  UInt32 removed = 0;
  UInt32 renamed_count = 0;
  for (UInt32 i = 0; i < items; ++i) {
    CPropVariant path;
    opened.archive->GetProperty(i, kpidPath, &path);
    const UString original = path.vt == VT_BSTR ? UString(path.bstrVal) : UString();
    UString current = normalize_archive_path(original);
    bool deleted = false;
    bool moved = false;
    for (const Change &change : changes) {
      std::vector<UString> one(1, change.from);
      if (selection_index(one, current) < 0) continue;
      if (change.kind == 0) { deleted = true; break; }
      UString updated = change.to;
      updated += current.Ptr(change.from.Len());
      current = updated;
      moved = true;
    }
    if (deleted) { ++removed; continue; }
    if (moved) ++renamed_count;
    kept.push_back(i);
    kept_new_paths.push_back(moved ? current : original);
    kept_renamed.push_back(moved);
    UString key = normalize_archive_path(current);
    key.MakeLower_Ascii();
    for (const UString &other : kept_paths) {
      if (other == key) {
        strncpy(out->message, "duplicate", sizeof(out->message) - 1);
        opened.archive->Close();
        return 0;
      }
    }
    kept_paths.push_back(key);
  }

  std::vector<ZipItem> added;
  for (std::uint32_t i = 0; i < add_count; ++i) {
    UString archive_entry = normalize_archive_path(from_utf8(adds[i].archive_path));
    if (archive_entry.IsEmpty()) return static_cast<int>(E_INVALIDARG);
    UString key = archive_entry;
    key.MakeLower_Ascii();
    for (const UString &existing : kept_paths) {
      if (existing == key) {
        strncpy(out->message, "duplicate", sizeof(out->message) - 1);
        opened.archive->Close();
        return 0;
      }
    }
    for (const ZipItem &other : added) {
      UString other_key = other.archive_path;
      other_key.MakeLower_Ascii();
      if (other_key == key) {
        strncpy(out->message, "duplicate", sizeof(out->message) - 1);
        opened.archive->Close();
        return 0;
      }
    }
    added.push_back(ZipItem{std::move(archive_entry), file_system_path(adds[i].source_path),
                            adds[i].size, adds[i].modified_seconds, adds[i].is_directory != 0});
  }
  if (removed == 0 && renamed_count == 0 && added.empty()) {
    strncpy(out->message, "no_match", sizeof(out->message) - 1);
    opened.archive->Close();
    return 0;
  }

  CMyComPtr<IOutArchive> out_archive;
  if (opened.archive->QueryInterface(IID_IOutArchive, reinterpret_cast<void **>(&out_archive)) != S_OK ||
      !out_archive) {
    strncpy(out->message, "unsupported_format", sizeof(out->message) - 1);
    opened.archive->Close();
    return 0;
  }
  const UString password_string = from_utf8(password ? password : "");
  CMyComPtr<ISetProperties> set_properties;
  if (out_archive->QueryInterface(IID_ISetProperties, reinterpret_cast<void **>(&set_properties)) == S_OK &&
      set_properties) {
    if (format == "zip") {
      const wchar_t *names[] = {L"m", L"x", L"cu", L"em"};
      CPropVariant values[4];
      values[0] = L"Deflate";
      values[1] = static_cast<UInt32>(6);
      values[2] = true;
      values[3] = L"ZipCrypto";
      set_properties->SetProperties(names, values, password_string.IsEmpty() ? 3 : 4);
    } else if (format == "7z") {
      const wchar_t *names[] = {L"x", L"he"};
      CPropVariant values[2];
      values[0] = static_cast<UInt32>(6);
      values[1] = true;  // keep file names hidden in an archive whose headers were encrypted
      set_properties->SetProperties(names, values, password_string.IsEmpty() ? 1 : 2);
    }
  }

  COutFileStream *output_spec = new COutFileStream;
  CMyComPtr<IOutStream> output_stream = output_spec;
  if (!output_spec->Create_ALWAYS(file_system_path(output_path))) return static_cast<int>(E_FAIL);
  SilkUpdateCallback *callback_spec = new SilkUpdateCallback(
      opened.archive, kept, kept_new_paths, kept_renamed, &added, password_string, progress,
      progress_context);
  CMyComPtr<IArchiveUpdateCallback> callback = callback_spec;
  result = out_archive->UpdateItems(output_stream, callback_spec->total_items(), callback);
  if (result == S_OK && output_spec->Close() != S_OK) result = E_FAIL;
  opened.archive->Close();
  out->extracted = removed;
  out->skipped = static_cast<std::uint32_t>(added.size());
  out->failed = renamed_count;
  return static_cast<int>(result);
}

// Every entry in one pass, read from the central directory only (libarchive visits each local
// header, which on a large archive means one seek per entry). A non-zero return stops the listing.
// `need_password` becomes 1 when the names are encrypted and the password is missing or wrong;
// `format` (32 bytes) receives the format's name.
typedef int (*SilkArchiveEntryCallback)(const char *path, std::uint64_t size, int size_set, int is_directory,
                                        int is_encrypted, std::uint64_t packed_size, int packed_set,
                                        std::int64_t modified, int modified_set, std::uint32_t crc, int crc_set,
                                        const char *method, std::uint32_t attributes, int attributes_set,
                                        void *context);

extern "C" int silk_7zip_list_entries(const char *archive_path, const char *password,
                                       SilkArchiveEntryCallback callback, void *context,
                                       int *need_password, char *format) {
  if (!archive_path || !callback || !need_password || !format) return static_cast<int>(E_INVALIDARG);
  *need_password = 0;
  memset(format, 0, 32);
  // Encrypted headers are read with the CRC table; nothing else may have filled it yet.
  static std::once_flag crc_initialized;
  std::call_once(crc_initialized, CrcGenerateTable);
  const FString native_archive = file_system_path(archive_path);
  CInFileStream *input_spec = new CInFileStream;
  CMyComPtr<IInStream> input = input_spec;
  if (!input_spec->Open(native_archive)) return static_cast<int>(E_FAIL);
  SilkZipOpenCallback *open_spec = new SilkZipOpenCallback(native_archive);
  CMyComPtr<IArchiveOpenCallback> open_callback = open_spec;
  open_spec->password = from_utf8(password ? password : "");

  int separator = -1;
  for (unsigned i = 0; i < native_archive.Len(); ++i)
    if (IS_PATH_SEPAR(native_archive[i])) separator = static_cast<int>(i);
  UString file_name = fs2us(FString(native_archive.Ptr() + (separator >= 0 ? separator + 1 : 0)));
  OpenedArchive opened;
  HRESULT result = open_detected(input, file_name, open_callback, true, opened);
  if (open_spec->password_failed(result)) *need_password = 1;
  if (result != S_OK) return static_cast<int>(result);
  strncpy(format, opened.format.Ptr(), 31);

  UInt32 items = 0;
  result = opened.archive->GetNumberOfItems(&items);
  if (result != S_OK) {
    opened.archive->Close();
    return static_cast<int>(result);
  }
  if (opened.format.IsEqualTo_Ascii_NoCase("zip")) choose_zip_name_encoding(opened.archive, items);
  for (UInt32 index = 0; index < items; ++index) {
    CPropVariant path, size, directory, encrypted, packed, modified, crc, method, attributes;
    if (opened.archive->GetProperty(index, kpidPath, &path) != S_OK || path.vt != VT_BSTR) {
      result = E_FAIL;
      break;
    }
    opened.archive->GetProperty(index, kpidSize, &size);
    opened.archive->GetProperty(index, kpidIsDir, &directory);
    opened.archive->GetProperty(index, kpidEncrypted, &encrypted);
    opened.archive->GetProperty(index, kpidPackSize, &packed);
    opened.archive->GetProperty(index, kpidMTime, &modified);
    opened.archive->GetProperty(index, kpidCRC, &crc);
    opened.archive->GetProperty(index, kpidMethod, &method);
    opened.archive->GetProperty(index, kpidAttrib, &attributes);

    bool failed = false;
    AString utf8_path = UnicodeStringToMultiByte(UString(path.bstrVal), CP_UTF8, '?', failed);
    if (failed) {
      result = E_FAIL;
      break;
    }
    AString utf8_method;
    if (method.vt == VT_BSTR) utf8_method = UnicodeStringToMultiByte(UString(method.bstrVal), CP_UTF8, '?', failed);

    UInt64 size_value = 0, packed_value = 0;
    const int size_set = ConvertPropVariantToUInt64(size, size_value) ? 1 : 0;
    const int packed_set = ConvertPropVariantToUInt64(packed, packed_value) ? 1 : 0;
    std::int64_t unix_time = 0;
    int modified_set = 0;
    if (modified.vt == VT_FILETIME) {
      const UInt64 ticks = (static_cast<UInt64>(modified.filetime.dwHighDateTime) << 32) | modified.filetime.dwLowDateTime;
      unix_time = static_cast<std::int64_t>(ticks / 10000000ULL) - 11644473600LL;
      modified_set = 1;
    }
    const int crc_set = crc.vt == VT_UI4 ? 1 : 0;
    const int attributes_set = attributes.vt == VT_UI4 ? 1 : 0;
    const int is_directory = directory.vt == VT_BOOL && directory.boolVal != VARIANT_FALSE;
    const int is_encrypted = encrypted.vt == VT_BOOL && encrypted.boolVal != VARIANT_FALSE;
    if (callback(utf8_path.Ptr(), size_value, size_set, is_directory, is_encrypted, packed_value, packed_set,
                 unix_time, modified_set, crc_set ? crc.ulVal : 0, crc_set, utf8_method.Ptr(),
                 attributes_set ? attributes.ulVal : 0, attributes_set, context) != 0) {
      result = E_ABORT;
      break;
    }
  }
  opened.archive->Close();
  return static_cast<int>(result);
}
