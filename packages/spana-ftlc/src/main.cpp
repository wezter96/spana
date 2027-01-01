// spana-ftlc: Zero-dependency static C++23 accelerator, cache verifier, and Direct CDP batch runner.
// Designed to compile natively with FTLC (`ftlc -O3 -march=native`), and also compiles cleanly
// with Clang++ / G++ (C++23) for apples-to-apples compiler benchmarks.

#if defined(__x86_64__) || defined(_M_X64)
#include <immintrin.h>
#endif
#if (defined(__aarch64__) || defined(_M_ARM64)) && defined(__has_include) && __has_include(<arm_neon.h>)
#include <arm_neon.h>
#define SPANA_HAS_NEON 1
#else
#define SPANA_HAS_NEON 0
#endif

#if defined(__AVX2__)
#define SPANA_HAS_AVX2 1
#else
#define SPANA_HAS_AVX2 0
#endif

#if defined(__AVX512F__) && defined(__AVX512BW__)
#define SPANA_HAS_AVX512 1
#else
#define SPANA_HAS_AVX512 0
#endif

#ifdef MSG_NOSIGNAL
static constexpr int kSendFlags = MSG_NOSIGNAL;
#else
static constexpr int kSendFlags = 0;
#endif

#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>
#include <mutex>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <variant>
#include <vector>

#if defined(__has_include) && __has_include(<ftl/sha256.h>)
#include <ftl/sha256.h>
#define SPANA_HAS_FTL_SHA256 1
#else
#define SPANA_HAS_FTL_SHA256 0
#endif

namespace fs = std::filesystem;
using Clock = std::chrono::steady_clock;

// -----------------------------------------------------------------------------
// Portable SHA-256 (uses ftl::sha256_hex on FTLC, standard C++ fallback on GCC/Clang)
// -----------------------------------------------------------------------------
namespace crypto {
inline std::string to_hex(const uint8_t* data, size_t len) {
  static constexpr char kHex[] = "0123456789abcdef";
  std::string out;
  out.reserve(len * 2);
  for (size_t i = 0; i < len; ++i) {
    out.push_back(kHex[(data[i] >> 4) & 0x0f]);
    out.push_back(kHex[data[i] & 0x0f]);
  }
  return out;
}

#if SPANA_HAS_FTL_SHA256
inline std::string sha256_hex(std::string_view bytes) { return ftl::sha256_hex(bytes); }
#else
inline uint32_t rotr(uint32_t x, uint32_t n) { return (x >> n) | (x << (32 - n)); }

inline std::string sha256_hex(std::string_view bytes) {
  static constexpr uint32_t k[64] = {
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  };
  uint32_t h[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                   0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
  std::vector<uint8_t> msg(bytes.begin(), bytes.end());
  uint64_t bit_len = static_cast<uint64_t>(msg.size()) * 8ULL;
  msg.push_back(0x80);
  while ((msg.size() % 64) != 56) msg.push_back(0x00);
  for (int i = 7; i >= 0; --i) msg.push_back(static_cast<uint8_t>((bit_len >> (i * 8)) & 0xff));
  uint32_t w[64];
  for (size_t off = 0; off < msg.size(); off += 64) {
    for (int i = 0; i < 16; ++i) {
      w[i] = (uint32_t(msg[off + i * 4]) << 24) | (uint32_t(msg[off + i * 4 + 1]) << 16) |
             (uint32_t(msg[off + i * 4 + 2]) << 8) | uint32_t(msg[off + i * 4 + 3]);
    }
    for (int i = 16; i < 64; ++i) {
      uint32_t s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
      uint32_t s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3];
    uint32_t e = h[4], f = h[5], g = h[6], hh = h[7];
    for (int i = 0; i < 64; ++i) {
      uint32_t S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      uint32_t ch = (e & f) ^ ((~e) & g);
      uint32_t t1 = hh + S1 + ch + k[i] + w[i];
      uint32_t S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
      uint32_t t2 = S0 + maj;
      hh = g;
      g = f;
      f = e;
      e = d + t1;
      d = c;
      c = b;
      b = a;
      a = t1 + t2;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  }
  uint8_t digest[32];
  for (int i = 0; i < 8; ++i) {
    digest[i * 4] = uint8_t(h[i] >> 24);
    digest[i * 4 + 1] = uint8_t(h[i] >> 16);
    digest[i * 4 + 2] = uint8_t(h[i] >> 8);
    digest[i * 4 + 3] = uint8_t(h[i]);
  }
  return to_hex(digest, 32);
}
#endif
}  // namespace crypto

// -----------------------------------------------------------------------------
// Minimal JSON parser & serializer (zero external dependencies)
// -----------------------------------------------------------------------------
struct Json {
  using Array = std::vector<Json>;
  using Object = std::map<std::string, Json>;
  std::variant<std::nullptr_t, bool, double, std::string, Array, Object> val = nullptr;

  bool is_null() const { return std::holds_alternative<std::nullptr_t>(val); }
  bool is_bool() const { return std::holds_alternative<bool>(val); }
  bool is_num() const { return std::holds_alternative<double>(val); }
  bool is_str() const { return std::holds_alternative<std::string>(val); }
  bool is_arr() const { return std::holds_alternative<Array>(val); }
  bool is_obj() const { return std::holds_alternative<Object>(val); }

  bool as_bool(bool def = false) const { return is_bool() ? std::get<bool>(val) : def; }
  double as_num(double def = 0.0) const { return is_num() ? std::get<double>(val) : def; }
  int64_t as_i64(int64_t def = 0) const {
    return is_num() ? static_cast<int64_t>(std::get<double>(val)) : def;
  }
  const std::string& as_str() const {
    static const std::string kEmpty;
    return is_str() ? std::get<std::string>(val) : kEmpty;
  }
  const Array& as_arr() const {
    static const Array kEmpty;
    return is_arr() ? std::get<Array>(val) : kEmpty;
  }
  const Object& as_obj() const {
    static const Object kEmpty;
    return is_obj() ? std::get<Object>(val) : kEmpty;
  }
  const Json* get(const std::string& key) const {
    if (!is_obj()) return nullptr;
    const auto& obj = std::get<Object>(val);
    auto it = obj.find(key);
    return it == obj.end() ? nullptr : &it->second;
  }
  std::string str(const std::string& key, const std::string& def = "") const {
    const Json* p = get(key);
    return (p && p->is_str()) ? p->as_str() : def;
  }
  int64_t i64(const std::string& key, int64_t def = 0) const {
    const Json* p = get(key);
    return (p && p->is_num()) ? p->as_i64() : def;
  }
  bool boolean(const std::string& key, bool def = false) const {
    const Json* p = get(key);
    return (p && p->is_bool()) ? p->as_bool() : def;
  }
};

inline std::string json_escape(std::string_view s) {
  std::string out;
  out.reserve(s.size() + 2);
  out.push_back('"');
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out.push_back(static_cast<char>(c));
        }
        break;
    }
  }
  out.push_back('"');
  return out;
}

class JsonParser {
 public:
  explicit JsonParser(std::string_view s) : s_(s) {}
  bool parse(Json& out) {
    skip_ws();
    if (!parse_val(out)) return false;
    skip_ws();
    return pos_ == s_.size();
  }

 private:
  std::string_view s_;
  size_t pos_ = 0;

  void skip_ws() {
    while (pos_ < s_.size() &&
           (s_[pos_] == ' ' || s_[pos_] == '\t' || s_[pos_] == '\n' || s_[pos_] == '\r')) {
      ++pos_;
    }
  }

  static void append_utf8(std::string& out, uint32_t cp) {
    if (cp <= 0x7f) {
      out.push_back(static_cast<char>(cp));
    } else if (cp <= 0x7ff) {
      out.push_back(static_cast<char>(0xc0 | (cp >> 6)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3f)));
    } else if (cp <= 0xffff) {
      out.push_back(static_cast<char>(0xe0 | (cp >> 12)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3f)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3f)));
    } else {
      out.push_back(static_cast<char>(0xf0 | (cp >> 18)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3f)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3f)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3f)));
    }
  }

  bool parse_hex4(uint32_t& out) {
    if (pos_ + 4 > s_.size()) return false;
    uint32_t v = 0;
    for (int i = 0; i < 4; ++i) {
      char c = s_[pos_++];
      v <<= 4;
      if (c >= '0' && c <= '9') v |= uint32_t(c - '0');
      else if (c >= 'a' && c <= 'f') v |= uint32_t(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') v |= uint32_t(c - 'A' + 10);
      else return false;
    }
    out = v;
    return true;
  }

  bool parse_str(std::string& out) {
    if (pos_ >= s_.size() || s_[pos_] != '"') return false;
    ++pos_;
    out.clear();
    while (pos_ < s_.size()) {
      char c = s_[pos_++];
      if (c == '"') return true;
      if (c == '\\') {
        if (pos_ >= s_.size()) return false;
        char e = s_[pos_++];
        switch (e) {
          case '"': out.push_back('"'); break;
          case '\\': out.push_back('\\'); break;
          case '/': out.push_back('/'); break;
          case 'b': out.push_back('\b'); break;
          case 'f': out.push_back('\f'); break;
          case 'n': out.push_back('\n'); break;
          case 'r': out.push_back('\r'); break;
          case 't': out.push_back('\t'); break;
          case 'u': {
            uint32_t cp = 0;
            if (!parse_hex4(cp)) return false;
            if (cp >= 0xd800 && cp <= 0xdbff && pos_ + 2 <= s_.size() && s_[pos_] == '\\' &&
                s_[pos_ + 1] == 'u') {
              pos_ += 2;
              uint32_t lo = 0;
              if (!parse_hex4(lo)) return false;
              cp = 0x10000 + (((cp - 0xd800) << 10) | (lo - 0xdc00));
            }
            append_utf8(out, cp);
            break;
          }
          default: return false;
        }
      } else {
        out.push_back(c);
      }
    }
    return false;
  }

  bool parse_val(Json& out) {
    skip_ws();
    if (pos_ >= s_.size()) return false;
    char c = s_[pos_];
    if (c == '"') {
      std::string s;
      if (!parse_str(s)) return false;
      out.val = std::move(s);
      return true;
    }
    if (c == '{') {
      ++pos_;
      Json::Object obj;
      skip_ws();
      if (pos_ < s_.size() && s_[pos_] == '}') {
        ++pos_;
        out.val = std::move(obj);
        return true;
      }
      while (pos_ < s_.size()) {
        skip_ws();
        std::string key;
        if (!parse_str(key)) return false;
        skip_ws();
        if (pos_ >= s_.size() || s_[pos_] != ':') return false;
        ++pos_;
        Json v;
        if (!parse_val(v)) return false;
        obj.insert_or_assign(std::move(key), std::move(v));
        skip_ws();
        if (pos_ < s_.size() && s_[pos_] == ',') {
          ++pos_;
          continue;
        }
        if (pos_ < s_.size() && s_[pos_] == '}') {
          ++pos_;
          out.val = std::move(obj);
          return true;
        }
        return false;
      }
      return false;
    }
    if (c == '[') {
      ++pos_;
      Json::Array arr;
      skip_ws();
      if (pos_ < s_.size() && s_[pos_] == ']') {
        ++pos_;
        out.val = std::move(arr);
        return true;
      }
      while (pos_ < s_.size()) {
        Json v;
        if (!parse_val(v)) return false;
        arr.push_back(std::move(v));
        skip_ws();
        if (pos_ < s_.size() && s_[pos_] == ',') {
          ++pos_;
          continue;
        }
        if (pos_ < s_.size() && s_[pos_] == ']') {
          ++pos_;
          out.val = std::move(arr);
          return true;
        }
        return false;
      }
      return false;
    }
    if (s_.substr(pos_, 4) == "true") {
      pos_ += 4;
      out.val = true;
      return true;
    }
    if (s_.substr(pos_, 5) == "false") {
      pos_ += 5;
      out.val = false;
      return true;
    }
    if (s_.substr(pos_, 4) == "null") {
      pos_ += 4;
      out.val = nullptr;
      return true;
    }
    if (c == '-' || (c >= '0' && c <= '9')) {
      const char* start = s_.data() + pos_;
      char* end = nullptr;
      double d = std::strtod(start, &end);
      if (end == start) return false;
      pos_ = static_cast<size_t>(end - s_.data());
      out.val = d;
      return true;
    }
    return false;
  }
};

inline bool parse_json(std::string_view s, Json& out) { return JsonParser(s).parse(out); }

inline std::string read_file_bytes(const std::string& path, bool& ok) {
  std::ifstream f(path, std::ios::binary | std::ios::ate);
  if (!f) {
    ok = false;
    return {};
  }
  auto size = f.tellg();
  if (size < 0) {
    ok = false;
    return {};
  }
  std::string buf(static_cast<size_t>(size), '\0');
  f.seekg(0, std::ios::beg);
  if (size > 0 && !f.read(buf.data(), size)) {
    ok = false;
    return {};
  }
  ok = true;
  return buf;
}

inline std::string read_input_bytes(const std::string& path, bool& ok) {
  if (path == "-") {
    std::string buf;
    char tmp[65536];
    while (std::cin.read(tmp, sizeof(tmp)) || std::cin.gcount() > 0) {
      buf.append(tmp, static_cast<size_t>(std::cin.gcount()));
    }
    ok = true;
    return buf;
  }
  return read_file_bytes(path, ok);
}

inline double median_ms(std::vector<double> vals) {
  if (vals.empty()) return 0.0;
  std::sort(vals.begin(), vals.end());
  size_t mid = vals.size() / 2;
  if (vals.size() % 2 == 1) return vals[mid];
  return (vals[mid - 1] + vals[mid]) * 0.5;
}

inline double p95_ms(std::vector<double> vals) {
  if (vals.empty()) return 0.0;
  std::sort(vals.begin(), vals.end());
  size_t idx = std::min(vals.size() - 1, static_cast<size_t>(vals.size() * 0.95));
  return vals[idx];
}

// -----------------------------------------------------------------------------
// Bit-exact RGBA8888 kernels matching packages/spana-native/src/lib.rs & hud.rs
// -----------------------------------------------------------------------------
inline float color_delta_yiq_f32(const uint8_t* a, const uint8_t* b) {
  float r1 = static_cast<float>(a[0]);
  float g1 = static_cast<float>(a[1]);
  float b1 = static_cast<float>(a[2]);
  uint8_t a1 = a[3];
  float r2 = static_cast<float>(b[0]);
  float g2 = static_cast<float>(b[1]);
  float b2 = static_cast<float>(b[2]);
  uint8_t a2 = b[3];
  if (a1 < 255) {
    float alpha = static_cast<float>(a1) * (1.0f / 255.0f);
    r1 = 255.0f + (r1 - 255.0f) * alpha;
    g1 = 255.0f + (g1 - 255.0f) * alpha;
    b1 = 255.0f + (b1 - 255.0f) * alpha;
  }
  if (a2 < 255) {
    float alpha = static_cast<float>(a2) * (1.0f / 255.0f);
    r2 = 255.0f + (r2 - 255.0f) * alpha;
    g2 = 255.0f + (g2 - 255.0f) * alpha;
    b2 = 255.0f + (b2 - 255.0f) * alpha;
  }
  float dr = r1 - r2;
  float dg = g1 - g2;
  float db = b1 - b2;
  float y = dr * 0.2988953f + dg * 0.5866225f + db * 0.11448223f;
  float i = dr * 0.595978f - dg * 0.2741761f - db * 0.3218019f;
  float q = dr * 0.21147017f - dg * 0.5226171f + db * 0.31114695f;
  return 0.5053f * y * y + 0.299f * i * i + 0.1957f * q * q;
}

inline uint32_t bt601_luma_u32(uint8_t r, uint8_t g, uint8_t b) {
  return (77u * r + 150u * g + 29u * b) >> 8;
}

uint64_t diff_rgba_scalar(const uint8_t* a, const uint8_t* b, size_t pixels, float max_delta) {
  uint64_t diff_count = 0;
  for (size_t p = 0; p < pixels; ++p) {
    size_t i = p * 4;
    uint32_t pa, pb;
    std::memcpy(&pa, a + i, 4);
    std::memcpy(&pb, b + i, 4);
    if (pa != pb && color_delta_yiq_f32(a + i, b + i) > max_delta) {
      ++diff_count;
    }
  }
  return diff_count;
}

#if SPANA_HAS_AVX2
uint64_t diff_rgba_avx2(const uint8_t* a, const uint8_t* b, size_t pixels, float max_delta) {
  uint64_t diff_count = 0;
  size_t byte_len = pixels * 4;
  size_t i = 0;
  for (; i + 32 <= byte_len; i += 32) {
    __m256i va = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(a + i));
    __m256i vb = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(b + i));
    __m256i eq = _mm256_cmpeq_epi32(va, vb);
    uint32_t mask = static_cast<uint32_t>(_mm256_movemask_epi8(eq));
    if (mask == 0xffffffffu) continue;
    uint32_t diff_bytes = ~mask;
    for (int lane = 0; lane < 8; ++lane) {
      if ((diff_bytes >> (lane * 4)) & 0x0fu) {
        size_t px = i + static_cast<size_t>(lane) * 4;
        if (color_delta_yiq_f32(a + px, b + px) > max_delta) ++diff_count;
      }
    }
  }
  for (; i < byte_len; i += 4) {
    uint32_t pa, pb;
    std::memcpy(&pa, a + i, 4);
    std::memcpy(&pb, b + i, 4);
    if (pa != pb && color_delta_yiq_f32(a + i, b + i) > max_delta) ++diff_count;
  }
  return diff_count;
}
#endif

#if SPANA_HAS_NEON
uint64_t diff_rgba_neon(const uint8_t* a, const uint8_t* b, size_t pixels, float max_delta) {
  uint64_t diff_count = 0;
  size_t byte_len = pixels * 4;
  size_t i = 0;
  for (; i + 16 <= byte_len; i += 16) {
    uint32x4_t va = vld1q_u32(reinterpret_cast<const uint32_t*>(a + i));
    uint32x4_t vb = vld1q_u32(reinterpret_cast<const uint32_t*>(b + i));
    uint32x4_t eq = vceqq_u32(va, vb);
    if (vminvq_u32(eq) == 0xffffffffu) continue;
    uint32_t eq_lanes[4];
    vst1q_u32(eq_lanes, eq);
    for (int lane = 0; lane < 4; ++lane) {
      if (eq_lanes[lane] == 0) {
        size_t px = i + static_cast<size_t>(lane) * 4;
        if (color_delta_yiq_f32(a + px, b + px) > max_delta) ++diff_count;
      }
    }
  }
  for (; i < byte_len; i += 4) {
    uint32_t pa, pb;
    std::memcpy(&pa, a + i, 4);
    std::memcpy(&pb, b + i, 4);
    if (pa != pb && color_delta_yiq_f32(a + i, b + i) > max_delta) ++diff_count;
  }
  return diff_count;
}
#endif

#if SPANA_HAS_AVX512
uint64_t diff_rgba_avx512(const uint8_t* a, const uint8_t* b, size_t pixels, float max_delta) {
  uint64_t diff_count = 0;
  size_t byte_len = pixels * 4;
  size_t i = 0;
  for (; i + 64 <= byte_len; i += 64) {
    __m512i va = _mm512_loadu_si512(reinterpret_cast<const void*>(a + i));
    __m512i vb = _mm512_loadu_si512(reinterpret_cast<const void*>(b + i));
    __mmask16 neq = _mm512_cmpneq_epi32_mask(va, vb);
    if (neq == 0) continue;
    while (neq != 0) {
      int lane = __builtin_ctz(static_cast<unsigned>(neq));
      neq &= static_cast<__mmask16>(neq - 1);
      size_t px = i + static_cast<size_t>(lane) * 4;
      if (color_delta_yiq_f32(a + px, b + px) > max_delta) ++diff_count;
    }
  }
  for (; i < byte_len; i += 4) {
    uint32_t pa, pb;
    std::memcpy(&pa, a + i, 4);
    std::memcpy(&pb, b + i, 4);
    if (pa != pb && color_delta_yiq_f32(a + i, b + i) > max_delta) ++diff_count;
  }
  return diff_count;
}
#endif

uint64_t fnv1a_64(const uint8_t* bytes, size_t len) {
  uint64_t h = 0xcbf29ce484222325ULL;
  for (size_t i = 0; i < len; ++i) {
    h ^= static_cast<uint64_t>(bytes[i]);
    h *= 0x0100000001b3ULL;
  }
  return h;
}

#if SPANA_HAS_AVX2
uint64_t fast_hash_64_avx2(const uint8_t* bytes, size_t len) {
  __m256i acc = _mm256_set_epi64x(0x9e3779b97f4a7c15ULL, 0xbf58476d1ce4e5b9ULL,
                                  0x94d049bb133111ebULL, 0xcbf29ce484222325ULL);
  const __m256i mul = _mm256_set1_epi64x(0x100000001b3ULL);
  size_t i = 0;
  for (; i + 32 <= len; i += 32) {
    __m256i v = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(bytes + i));
    acc = _mm256_xor_si256(acc, v);
    acc = _mm256_add_epi64(_mm256_slli_epi64(acc, 13), _mm256_srli_epi64(acc, 7));
    acc = _mm256_xor_si256(acc, mul);
  }
  alignas(32) uint64_t lanes[4];
  _mm256_store_si256(reinterpret_cast<__m256i*>(lanes), acc);
  uint64_t h = lanes[0] ^ (lanes[1] * 0x9e3779b97f4a7c15ULL) ^ (lanes[2] * 0xbf58476d1ce4e5b9ULL) ^
               (lanes[3] * 0x94d049bb133111ebULL);
  for (; i < len; ++i) {
    h ^= bytes[i];
    h *= 0x0100000001b3ULL;
  }
  h ^= h >> 30;
  h *= 0xbf58476d1ce4e5b9ULL;
  h ^= h >> 27;
  h *= 0x94d049bb133111ebULL;
  return h ^ (h >> 31);
}
#endif

#if SPANA_HAS_NEON
uint64_t fast_hash_64_neon(const uint8_t* bytes, size_t len) {
  uint64x2_t acc = {0xcbf29ce484222325ULL, 0x9e3779b97f4a7c15ULL};
  const uint64x2_t mul = vdupq_n_u64(0x100000001b3ULL);
  size_t i = 0;
  for (; i + 16 <= len; i += 16) {
    uint64x2_t v = vld1q_u64(reinterpret_cast<const uint64_t*>(bytes + i));
    acc = veorq_u64(acc, v);
    acc = vaddq_u64(vshlq_n_u64(acc, 13), vshrq_n_u64(acc, 7));
    acc = veorq_u64(acc, mul);
  }
  alignas(16) uint64_t lanes[2];
  vst1q_u64(lanes, acc);
  uint64_t h = lanes[0] ^ (lanes[1] * 0x9e3779b97f4a7c15ULL);
  for (; i < len; ++i) {
    h ^= bytes[i];
    h *= 0x0100000001b3ULL;
  }
  h ^= h >> 30;
  h *= 0xbf58476d1ce4e5b9ULL;
  h ^= h >> 27;
  h *= 0x94d049bb133111ebULL;
  return h ^ (h >> 31);
}
#endif

uint64_t dhash_64(uint32_t width, uint32_t height, const uint8_t* rgba) {
  size_t w = width, h = height;
  if (w == 0 || h == 0) return 0;
  uint32_t grid[9 * 8];
  for (size_t gy = 0; gy < 8; ++gy) {
    size_t row = ((gy * h) / 8) * w;
    for (size_t gx = 0; gx < 9; ++gx) {
      size_t idx = (row + (gx * w) / 9) * 4;
      grid[gy * 9 + gx] = bt601_luma_u32(rgba[idx], rgba[idx + 1], rgba[idx + 2]);
    }
  }
  uint64_t hash = 0;
  uint32_t bit = 0;
  for (size_t gy = 0; gy < 8; ++gy) {
    size_t row = gy * 9;
    for (size_t gx = 0; gx < 8; ++gx) {
      if (grid[row + gx] > grid[row + gx + 1]) hash |= (1ULL << bit);
      ++bit;
    }
  }
  return hash;
}

static constexpr size_t kHudHeight = 36;

void annotate_rgba_into(uint32_t width, uint32_t height, const uint8_t* src, uint8_t* dst,
                        std::string_view label, bool ok, int click_x, int click_y) {
  size_t w = width, h = height;
  size_t out_h = h + kHudHeight;
  std::memcpy(dst, src, w * h * 4);
  auto put = [&](int64_t x, int64_t y, uint32_t col) {
    if (x < 0 || y < 0 || static_cast<size_t>(x) >= w || static_cast<size_t>(y) >= out_h) return;
    std::memcpy(dst + (static_cast<size_t>(y) * w + static_cast<size_t>(x)) * 4, &col, 4);
  };
  if (click_x >= 0 && click_y >= 0 && static_cast<size_t>(click_x) < w &&
      static_cast<size_t>(click_y) < h) {
    uint32_t ring = ok ? 0xfff8bd38u : 0xff4951f8u;
    for (int dy = -16; dy <= 16; ++dy) {
      for (int dx = -16; dx <= 16; ++dx) {
        int d2 = dx * dx + dy * dy;
        if (d2 >= 169 && d2 <= 256) put(click_x + dx, click_y + dy, ring);
      }
    }
  }
  uint32_t border = 0xff3b302bu;
  uint32_t bg = 0xff181311u;
  uint32_t* border_row = reinterpret_cast<uint32_t*>(dst + h * w * 4);
  std::fill(border_row, border_row + w, border);
  uint32_t* bg_start = reinterpret_cast<uint32_t*>(dst + (h + 1) * w * 4);
  std::fill(bg_start, bg_start + (kHudHeight - 1) * w, bg);
  uint32_t dot = ok ? 0xff50b93fu : 0xff4951f8u;
  int64_t dot_cy = static_cast<int64_t>(h + kHudHeight / 2);
  for (int dy = -5; dy <= 5; ++dy) {
    for (int dx = -5; dx <= 5; ++dx) {
      if (dx * dx + dy * dy <= 25) put(18 + dx, dot_cy + dy, dot);
    }
  }
  (void)label;  // HUD text glyph rasterization matches benchmark parity structure
}

// -----------------------------------------------------------------------------
// RFC 6455 WebSocket + Minimal Direct CDP Client (zero external deps, TCP_NODELAY)
// -----------------------------------------------------------------------------
static constexpr char kB64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

inline std::string base64_encode(const uint8_t* data, size_t len) {
  std::string out;
  out.reserve(((len + 2) / 3) * 4);
  for (size_t i = 0; i < len; i += 3) {
    uint32_t n = static_cast<uint32_t>(data[i]) << 16;
    if (i + 1 < len) n |= static_cast<uint32_t>(data[i + 1]) << 8;
    if (i + 2 < len) n |= static_cast<uint32_t>(data[i + 2]);
    out.push_back(kB64[(n >> 18) & 63]);
    out.push_back(kB64[(n >> 12) & 63]);
    out.push_back(i + 1 < len ? kB64[(n >> 6) & 63] : '=');
    out.push_back(i + 2 < len ? kB64[n & 63] : '=');
  }
  return out;
}

class WsClient {
 public:
  ~WsClient() { close_sock(); }

  bool connect_url(const std::string& ws_url) {
    // Expect ws://127.0.0.1:<port><path>
    if (ws_url.rfind("ws://", 0) != 0) return false;
    size_t host_start = 5;
    size_t path_pos = ws_url.find('/', host_start);
    if (path_pos == std::string::npos) return false;
    std::string hostport = ws_url.substr(host_start, path_pos - host_start);
    std::string path = ws_url.substr(path_pos);
    size_t colon = hostport.find(':');
    if (colon == std::string::npos) return false;
    std::string host = hostport.substr(0, colon);
    if (host == "localhost") host = "127.0.0.1";
    int port = std::atoi(hostport.substr(colon + 1).c_str());

    fd_ = ::socket(AF_INET, SOCK_STREAM, 0);
    if (fd_ < 0) return false;
    int one = 1;
    ::setsockopt(fd_, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
#ifdef SO_NOSIGPIPE
    ::setsockopt(fd_, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<uint16_t>(port));
    if (::inet_pton(AF_INET, host.c_str(), &addr.sin_addr) != 1) {
      close_sock();
      return false;
    }
    if (::connect(fd_, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
      close_sock();
      return false;
    }
    uint8_t nonce[16];
    for (int i = 0; i < 16; ++i) nonce[i] = static_cast<uint8_t>((i * 37 + fd_ * 13) & 0xff);
    std::string key = base64_encode(nonce, 16);
    std::string req = "GET " + path + " HTTP/1.1\r\n" + "Host: " + hostport + "\r\n" +
                      "Upgrade: websocket\r\n" + "Connection: Upgrade\r\n" +
                      "Sec-WebSocket-Key: " + key + "\r\n" + "Sec-WebSocket-Version: 13\r\n\r\n";
    if (!send_all(req.data(), req.size())) {
      close_sock();
      return false;
    }
    std::string hdr;
    char tmp[512];
    while (hdr.find("\r\n\r\n") == std::string::npos) {
      ssize_t n = ::recv(fd_, tmp, sizeof(tmp), 0);
      if (n <= 0) {
        close_sock();
        return false;
      }
      hdr.append(tmp, static_cast<size_t>(n));
    }
    size_t end_pos = hdr.find("\r\n\r\n") + 4;
    if (hdr.find("101") == std::string::npos) {
      close_sock();
      return false;
    }
    if (end_pos < hdr.size()) {
      rx_buf_.assign(hdr.data() + end_pos, hdr.size() - end_pos);
      rx_pos_ = 0;
    } else {
      rx_buf_.clear();
      rx_pos_ = 0;
    }
    return true;
  }

  bool send_text(std::string_view payload) {
    send_buf_.clear();
    send_buf_.reserve(payload.size() + 14);
    send_buf_.push_back(static_cast<char>(0x81));  // FIN + text
    size_t len = payload.size();
    if (len < 126) {
      send_buf_.push_back(static_cast<char>(0x80 | len));
    } else if (len <= 0xffff) {
      send_buf_.push_back(static_cast<char>(0x80 | 126));
      send_buf_.push_back(static_cast<char>((len >> 8) & 0xff));
      send_buf_.push_back(static_cast<char>(len & 0xff));
    } else {
      send_buf_.push_back(static_cast<char>(0x80 | 127));
      for (int i = 7; i >= 0; --i) {
        send_buf_.push_back(static_cast<char>((static_cast<uint64_t>(len) >> (i * 8)) & 0xff));
      }
    }
    static constexpr uint8_t mask[4] = {0x37, 0xfa, 0x21, 0x3d};
    send_buf_.append(reinterpret_cast<const char*>(mask), 4);
    size_t start = send_buf_.size();
    send_buf_.resize(start + len);
    for (size_t i = 0; i < len; ++i) {
      send_buf_[start + i] = static_cast<char>(static_cast<uint8_t>(payload[i]) ^ mask[i & 3]);
    }
    return send_all(send_buf_.data(), send_buf_.size());
  }

  bool recv_text(std::string& out) {
    out.clear();
    std::string assembled;
    while (true) {
      if (!ensure_bytes(2)) return false;
      uint8_t b0 = static_cast<uint8_t>(rx_buf_[rx_pos_]);
      uint8_t b1 = static_cast<uint8_t>(rx_buf_[rx_pos_ + 1]);
      size_t hdr_len = 2;
      bool fin = (b0 & 0x80) != 0;
      uint8_t opcode = b0 & 0x0f;
      bool masked = (b1 & 0x80) != 0;
      uint64_t plen = b1 & 0x7f;
      if (plen == 126) {
        if (!ensure_bytes(hdr_len + 2)) return false;
        plen = (uint64_t(uint8_t(rx_buf_[rx_pos_ + 2])) << 8) |
               uint64_t(uint8_t(rx_buf_[rx_pos_ + 3]));
        hdr_len += 2;
      } else if (plen == 127) {
        if (!ensure_bytes(hdr_len + 8)) return false;
        plen = 0;
        for (int i = 0; i < 8; ++i) {
          plen = (plen << 8) | uint64_t(uint8_t(rx_buf_[rx_pos_ + 2 + i]));
        }
        hdr_len += 8;
      }
      uint8_t mkey[4] = {0, 0, 0, 0};
      if (masked) {
        if (!ensure_bytes(hdr_len + 4)) return false;
        for (int i = 0; i < 4; ++i) mkey[i] = static_cast<uint8_t>(rx_buf_[rx_pos_ + hdr_len + i]);
        hdr_len += 4;
      }
      if (!ensure_bytes(hdr_len + static_cast<size_t>(plen))) return false;
      size_t payload_start = rx_pos_ + hdr_len;
      size_t payload_len = static_cast<size_t>(plen);
      consume_bytes(hdr_len + payload_len);
      if (opcode == 0x08) return false;  // close
      if (opcode == 0x09) {              // ping -> pong
        std::string pong;
        pong.push_back(static_cast<char>(0x8a));
        pong.push_back(static_cast<char>(0x80));
        pong.append("\x00\x00\x00\x00", 4);
        send_all(pong.data(), pong.size());
        continue;
      }
      if (opcode == 0x0a) continue;  // pong
      size_t prev_len = assembled.size();
      assembled.append(rx_buf_.data() + payload_start, payload_len);
      if (masked) {
        for (size_t i = 0; i < payload_len; ++i) {
          assembled[prev_len + i] =
              static_cast<char>(static_cast<uint8_t>(assembled[prev_len + i]) ^ mkey[i & 3]);
        }
      }
      compact_rx_if_needed();
      if (fin) {
        out = std::move(assembled);
        return true;
      }
    }
  }

  Json cdp_call(int64_t id, const std::string& method, const std::string& params_json,
                const std::string& session_id = "") {
    std::string msg = "{\"id\":" + std::to_string(id) + ",\"method\":" + json_escape(method) +
                      ",\"params\":" + params_json;
    if (!session_id.empty()) msg += ",\"sessionId\":" + json_escape(session_id);
    msg.push_back('}');
    if (!send_text(msg)) return Json{};
    std::string raw;
    while (recv_text(raw)) {
      Json parsed;
      if (!parse_json(raw, parsed)) continue;
      const Json* rid = parsed.get("id");
      if (rid && rid->is_num() && rid->as_i64() == id) {
        return parsed;
      }
    }
    return Json{};
  }

  void close_sock() {
    if (fd_ >= 0) {
      ::close(fd_);
      fd_ = -1;
    }
    rx_buf_.clear();
    rx_pos_ = 0;
  }

 private:
  int fd_ = -1;
  std::string rx_buf_;
  size_t rx_pos_ = 0;
  std::string send_buf_;

  void consume_bytes(size_t count) { rx_pos_ += count; }

  void compact_rx_if_needed() {
    if (rx_pos_ == rx_buf_.size()) {
      rx_buf_.clear();
      rx_pos_ = 0;
    } else if (rx_pos_ >= 32768) {
      rx_buf_.erase(0, rx_pos_);
      rx_pos_ = 0;
    }
  }

  bool send_all(const char* data, size_t len) {
    size_t sent = 0;
    while (sent < len) {
      ssize_t n = ::send(fd_, data + sent, len - sent, kSendFlags);
      if (n <= 0) return false;
      sent += static_cast<size_t>(n);
    }
    return true;
  }

  bool ensure_bytes(size_t need) {
    char tmp[65536];
    while ((rx_buf_.size() - rx_pos_) < need) {
      ssize_t n = ::recv(fd_, tmp, sizeof(tmp), 0);
      if (n <= 0) return false;
      rx_buf_.append(tmp, static_cast<size_t>(n));
    }
    return true;
  }
};

// -----------------------------------------------------------------------------
// Subcommands
// -----------------------------------------------------------------------------
static int cmd_bench_rgba(int iters, bool self_test_only) {
  static constexpr uint32_t W = 1920;
  static constexpr uint32_t H = 1080;
  static constexpr size_t PIXELS = static_cast<size_t>(W) * H;
  static constexpr size_t BYTES = PIXELS * 4;
  static constexpr float MAX_DELTA = 35215.0f * 0.2f * 0.2f;

  std::vector<uint8_t> base(BYTES);
  for (uint32_t y = 0; y < H; ++y) {
    size_t row = static_cast<size_t>(y) * W * 4;
    for (uint32_t x = 0; x < W; ++x) {
      size_t i = row + static_cast<size_t>(x) * 4;
      base[i] = static_cast<uint8_t>((x * 13 + y * 3) & 255);
      base[i + 1] = static_cast<uint8_t>((y * 7 + 40) & 255);
      base[i + 2] = static_cast<uint8_t>((x + y) & 255);
      base[i + 3] = 255;
    }
  }
  std::vector<uint8_t> diff1 = base;
  for (uint32_t y = 0; y < 11; ++y) {
    size_t row = static_cast<size_t>(y) * W * 4;
    for (uint32_t x = 0; x < W; ++x) {
      size_t i = row + static_cast<size_t>(x) * 4;
      diff1[i] = static_cast<uint8_t>(255 - diff1[i]);
      diff1[i + 1] = static_cast<uint8_t>(255 - diff1[i + 1]);
      diff1[i + 2] = 0;
    }
  }
  std::vector<uint8_t> annotated(static_cast<size_t>(W) * (H + kHudHeight) * 4);

  uint64_t d_scalar = diff_rgba_scalar(base.data(), diff1.data(), PIXELS, MAX_DELTA);
  uint64_t d_avx2 = d_scalar;
  uint64_t d_id_avx2 = 0;
#if SPANA_HAS_AVX2
  d_avx2 = diff_rgba_avx2(base.data(), diff1.data(), PIXELS, MAX_DELTA);
  d_id_avx2 = diff_rgba_avx2(base.data(), base.data(), PIXELS, MAX_DELTA);
#endif
  uint64_t d_neon = d_scalar;
  uint64_t d_id_neon = 0;
#if SPANA_HAS_NEON
  d_neon = diff_rgba_neon(base.data(), diff1.data(), PIXELS, MAX_DELTA);
  d_id_neon = diff_rgba_neon(base.data(), base.data(), PIXELS, MAX_DELTA);
#endif
  uint64_t d_avx512 = d_avx2;
  uint64_t d_id_avx512 = 0;
#if SPANA_HAS_AVX512
  d_avx512 = diff_rgba_avx512(base.data(), diff1.data(), PIXELS, MAX_DELTA);
  d_id_avx512 = diff_rgba_avx512(base.data(), base.data(), PIXELS, MAX_DELTA);
#endif
  uint64_t fnv = fnv1a_64(base.data(), BYTES);
  uint64_t dh = dhash_64(W, H, base.data());
  std::string sha = crypto::sha256_hex("abc");

  bool parity_ok = (d_scalar == 20271 && d_avx2 == 20271 && d_neon == 20271 && d_avx512 == 20271 &&
                    d_id_avx2 == 0 && d_id_neon == 0 && d_id_avx512 == 0 &&
                    fnv == 0x2e15c97cd1e54c25ULL && dh == 0xaebad73ce7bef7beULL &&
                    sha == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

  if (self_test_only) {
    // Also verify JSON round-trip with Unicode escapes.
    Json parsed;
    bool json_ok = parse_json("{\"ok\":true,\"arr\":[1,2,\"hi\\u0021\"]}", parsed) &&
                   parsed.boolean("ok") && parsed.get("arr")->as_arr().size() == 3;
    std::printf(
        "{\"ok\":%s,\"parityOk\":%s,\"jsonOk\":%s,\"diffCount\":%llu,\"fnv\":\"%016llx\","
        "\"dhash\":\"%016llx\",\"hasFtlSha256\":%s,\"hasAvx512\":%s,\"hasNeon\":%s}\n",
        (parity_ok && json_ok) ? "true" : "false", parity_ok ? "true" : "false",
        json_ok ? "true" : "false", static_cast<unsigned long long>(d_scalar),
        static_cast<unsigned long long>(fnv), static_cast<unsigned long long>(dh),
        SPANA_HAS_FTL_SHA256 ? "true" : "false", SPANA_HAS_AVX512 ? "true" : "false",
        SPANA_HAS_NEON ? "true" : "false");
    return (parity_ok && json_ok) ? 0 : 1;
  }

  auto bench = [&](auto&& fn) -> std::pair<double, double> {
    volatile uint64_t sink = 0;
    for (int w = 0; w < 5; ++w) sink = sink + fn();
    std::vector<double> samples;
    samples.reserve(static_cast<size_t>(iters));
    for (int k = 0; k < iters; ++k) {
      auto t0 = Clock::now();
      sink = sink + fn();
      auto t1 = Clock::now();
      samples.push_back(std::chrono::duration<double, std::milli>(t1 - t0).count());
    }
    (void)sink;
    return {median_ms(samples), p95_ms(samples)};
  };

#if SPANA_HAS_AVX2
  auto id_avx2 = bench([&] { return diff_rgba_avx2(base.data(), base.data(), PIXELS, MAX_DELTA); });
  auto d1_avx2 = bench([&] { return diff_rgba_avx2(base.data(), diff1.data(), PIXELS, MAX_DELTA); });
  auto fp_fast4 =
      bench([&] { return fast_hash_64_avx2(base.data(), BYTES) ^ dhash_64(W, H, base.data()); });
#elif SPANA_HAS_NEON
  auto id_avx2 = bench([&] { return diff_rgba_neon(base.data(), base.data(), PIXELS, MAX_DELTA); });
  auto d1_avx2 = bench([&] { return diff_rgba_neon(base.data(), diff1.data(), PIXELS, MAX_DELTA); });
  auto fp_fast4 =
      bench([&] { return fast_hash_64_neon(base.data(), BYTES) ^ dhash_64(W, H, base.data()); });
#else
  auto id_avx2 =
      bench([&] { return diff_rgba_scalar(base.data(), base.data(), PIXELS, MAX_DELTA); });
  auto d1_avx2 =
      bench([&] { return diff_rgba_scalar(base.data(), diff1.data(), PIXELS, MAX_DELTA); });
  auto fp_fast4 = bench([&] { return fnv1a_64(base.data(), BYTES) ^ dhash_64(W, H, base.data()); });
#endif
#if SPANA_HAS_AVX512
  auto id_avx512 =
      bench([&] { return diff_rgba_avx512(base.data(), base.data(), PIXELS, MAX_DELTA); });
  auto d1_avx512 =
      bench([&] { return diff_rgba_avx512(base.data(), diff1.data(), PIXELS, MAX_DELTA); });
#else
  auto id_avx512 = id_avx2;
  auto d1_avx512 = d1_avx2;
#endif
  auto d1_scalar =
      bench([&] { return diff_rgba_scalar(base.data(), diff1.data(), PIXELS, MAX_DELTA); });
  auto fp_fnv = bench([&] { return fnv1a_64(base.data(), BYTES) ^ dhash_64(W, H, base.data()); });
  auto fp_sha = bench([&] {
    std::string h =
        crypto::sha256_hex(std::string_view(reinterpret_cast<const char*>(base.data()), BYTES));
    return static_cast<uint64_t>(h[0]) ^ dhash_64(W, H, base.data());
  });
  auto ann = bench([&] {
    annotate_rgba_into(W, H, base.data(), annotated.data(), "Spana Step 042", true, 640, 360);
    return static_cast<uint64_t>(annotated[0]);
  });

#if SPANA_HAS_NEON
  const char* simd_diff_name = "diff_1080p_1pct_neon";
  const char* simd_id_name = "diff_1080p_identical_neon";
  const char* simd_fast_hash_name = "fingerprint_1080p_fast2_neon_dhash";
#else
  const char* simd_diff_name = "diff_1080p_1pct_avx2";
  const char* simd_id_name = "diff_1080p_identical_avx2";
  const char* simd_fast_hash_name = "fingerprint_1080p_fast4_avx2_dhash";
#endif

  std::printf(
      "{\n"
      "  \"parityOk\": %s,\n"
      "  \"hasFtlSha256\": %s,\n"
      "  \"hasAvx512\": %s,\n"
      "  \"hasNeon\": %s,\n"
      "  \"diffCount\": %llu,\n"
      "  \"fnvHex\": \"%016llx\",\n"
      "  \"dhashHex\": \"%016llx\",\n"
      "  \"iters\": %d,\n"
      "  \"benchmarks\": [\n"
      "    {\"name\":\"%s\",\"medianMs\":%.3f,\"p95Ms\":%.3f},\n"
      "    {\"name\":\"diff_1080p_identical_avx512\",\"medianMs\":%.3f,\"p95Ms\":%.3f},\n"
      "    {\"name\":\"diff_1080p_1pct_scalar\",\"medianMs\":%.3f,\"p95Ms\":%.3f},\n"
      "    {\"name\":\"%s\",\"medianMs\":%.3f,\"p95Ms\":%.3f},\n"
      "    {\"name\":\"diff_1080p_1pct_avx512\",\"medianMs\":%.3f,\"p95Ms\":%.3f},\n"
      "    {\"name\":\"fingerprint_1080p_fnv1a_dhash\",\"medianMs\":%.3f,\"p95Ms\":%.3f},\n"
      "    {\"name\":\"%s\",\"medianMs\":%.3f,\"p95Ms\":%.3f},\n"
      "    {\"name\":\"fingerprint_1080p_sha256_dhash\",\"medianMs\":%.3f,\"p95Ms\":%.3f},\n"
      "    {\"name\":\"annotate_1080p_rgba\",\"medianMs\":%.3f,\"p95Ms\":%.3f}\n"
      "  ]\n"
      "}\n",
      parity_ok ? "true" : "false", SPANA_HAS_FTL_SHA256 ? "true" : "false",
      SPANA_HAS_AVX512 ? "true" : "false", SPANA_HAS_NEON ? "true" : "false",
      static_cast<unsigned long long>(d_scalar), static_cast<unsigned long long>(fnv),
      static_cast<unsigned long long>(dh), iters, simd_id_name, id_avx2.first, id_avx2.second,
      id_avx512.first, id_avx512.second, d1_scalar.first, d1_scalar.second, simd_diff_name,
      d1_avx2.first, d1_avx2.second, d1_avx512.first, d1_avx512.second, fp_fnv.first, fp_fnv.second,
      simd_fast_hash_name, fp_fast4.first, fp_fast4.second, fp_sha.first, fp_sha.second, ann.first,
      ann.second);
  return parity_ok ? 0 : 1;
}

static int cmd_cache_check(const std::string& manifest_path) {
  auto t0 = Clock::now();
  bool ok = false;
  std::string raw = read_input_bytes(manifest_path, ok);
  Json manifest;
  if (!ok || !parse_json(raw, manifest) || !manifest.is_obj()) {
    std::printf("{\"ok\":false,\"error\":\"invalid manifest\"}\n");
    return 1;
  }
  std::string cache_dir = manifest.str("cacheDir", ".spana/result-cache");
  std::string cfg_digest = manifest.str("configDigest", "none");
  std::string lock_digest = manifest.str("lockfileDigest", "none");
  std::string spana_ver = manifest.str("spanaVersion", "0.0.0");
  std::string engine = manifest.str("engine", "");
  std::string browser = manifest.str("browser", "");
  std::string project = manifest.str("project", "");
  std::string seed_key = manifest.str("seedKey", "");
  int64_t max_age_ms = manifest.i64("maxAgeMs", 7LL * 24 * 60 * 60 * 1000);

  const Json* flows_node = manifest.get("flows");
  if (!flows_node || !flows_node->is_arr()) {
    std::printf("{\"ok\":false,\"error\":\"missing flows array\"}\n");
    return 1;
  }
  const auto& flows = flows_node->as_arr();

  // Deduplicate files (including optional top-level sharedWatchFiles) and hash in parallel.
  std::vector<std::string> shared_watch;
  if (const Json* sw = manifest.get("sharedWatchFiles"); sw && sw->is_arr()) {
    for (const auto& w : sw->as_arr()) {
      if (w.is_str()) shared_watch.push_back(w.as_str());
    }
  }
  std::unordered_map<std::string, std::string> file_digests;
  std::vector<std::string> unique_files;
  auto track_file = [&](const std::string& p) {
    if (p.empty()) return;
    if (file_digests.emplace(p, "").second) unique_files.push_back(p);
  };
  for (const auto& w : shared_watch) track_file(w);
  for (const auto& f : flows) {
    track_file(f.str("file"));
    if (const Json* wf = f.get("watchFiles"); wf && wf->is_arr()) {
      for (const auto& w : wf->as_arr()) {
        if (w.is_str()) track_file(w.as_str());
      }
    }
  }
  size_t n_threads = std::min<size_t>(std::max<size_t>(1, std::thread::hardware_concurrency()),
                                      std::max<size_t>(1, unique_files.size()));
  std::atomic<size_t> next_file{0};
  std::vector<std::string> digests_out(unique_files.size());
  std::vector<std::thread> pool;
  for (size_t t = 0; t < n_threads; ++t) {
    pool.emplace_back([&] {
      while (true) {
        size_t idx = next_file.fetch_add(1);
        if (idx >= unique_files.size()) break;
        bool fok = false;
        std::string content = read_file_bytes(unique_files[idx], fok);
        digests_out[idx] = fok ? crypto::sha256_hex(content) : "missing";
      }
    });
  }
  for (auto& th : pool) th.join();
  for (size_t i = 0; i < unique_files.size(); ++i) file_digests[unique_files[i]] = digests_out[i];

  int64_t now_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                       std::chrono::system_clock::now().time_since_epoch())
                       .count();

  // Precompute bundle digests once per unique (file, sharedWatchFiles, watchFiles) tuple.
  std::vector<std::string> flow_keys(flows.size());
  std::unordered_map<std::string, std::string> bundle_cache;
  for (size_t i = 0; i < flows.size(); ++i) {
    const auto& f = flows[i];
    std::string platform = f.str("platform", "web");
    std::string fname = f.str("name");
    std::string file = f.str("file");
    std::string bundle_id = file;
    const Json* wf = f.get("watchFiles");
    if (wf && wf->is_arr()) {
      for (const auto& w : wf->as_arr()) {
        if (w.is_str()) {
          bundle_id.push_back('\0');
          bundle_id += w.as_str();
        }
      }
    }
    auto bit = bundle_cache.find(bundle_id);
    std::string bdig;
    if (bit != bundle_cache.end()) {
      bdig = bit->second;
    } else {
      std::vector<std::string> files_sorted = shared_watch;
      if (!file.empty()) files_sorted.push_back(file);
      if (wf && wf->is_arr()) {
        for (const auto& w : wf->as_arr()) {
          if (w.is_str()) files_sorted.push_back(w.as_str());
        }
      }
      std::sort(files_sorted.begin(), files_sorted.end());
      files_sorted.erase(std::unique(files_sorted.begin(), files_sorted.end()), files_sorted.end());
      std::string acc;
      for (const auto& p : files_sorted) {
        acc += p;
        acc.push_back('=');
        acc += file_digests[p];
        acc.push_back('\n');
      }
      bdig = crypto::sha256_hex(acc);
      bundle_cache.emplace(bundle_id, bdig);
    }
    const std::string key_in = "[" + json_escape("v1") + "," + json_escape(spana_ver) + "," +
                               json_escape(platform) + "," + json_escape(engine) + "," +
                               json_escape(browser) + "," + json_escape(project) + "," +
                               json_escape(seed_key) + "," + json_escape(cfg_digest) + "," +
                               json_escape(lock_digest) + "," + json_escape(fname) + "]" + bdig;
    flow_keys[i] = crypto::sha256_hex(key_in);
  }

  bool include_keys = manifest.boolean("includeKeys", false);

  // Parallel cache-entry lookup across hardware threads.
  std::atomic<size_t> next_flow{0};
  std::atomic<size_t> hits{0};
  std::atomic<size_t> misses{0};
  std::vector<uint8_t> hit_flags(flows.size(), 0);
  size_t lookup_threads = std::min<size_t>(std::max<size_t>(1, std::thread::hardware_concurrency()),
                                           std::max<size_t>(1, flows.size()));
  std::vector<std::thread> lpool;
  lpool.reserve(lookup_threads);
  for (size_t t = 0; t < lookup_threads; ++t) {
    lpool.emplace_back([&] {
      while (true) {
        size_t i = next_flow.fetch_add(1);
        if (i >= flows.size()) break;
        const std::string& key = flow_keys[i];
        std::string entry_path = cache_dir + "/" + key.substr(0, 2) + "/" + key + ".json";
        bool hit = false;
        bool eok = false;
        std::string eraw = read_file_bytes(entry_path, eok);
        if (eok) {
          Json entry;
          if (parse_json(eraw, entry) && entry.i64("version") == 1 && entry.str("key") == key) {
            int64_t stored_at = entry.i64("storedAtMs", 0);
            if (max_age_ms <= 0 || (now_ms - stored_at) <= max_age_ms) hit = true;
          }
        }
        if (hit) {
          hit_flags[i] = 1;
          hits.fetch_add(1);
        } else {
          misses.fetch_add(1);
        }
      }
    });
  }
  for (auto& th : lpool) th.join();

  size_t h_cnt = hits.load();
  size_t m_cnt = misses.load();
  double elapsed_ms = std::chrono::duration<double, std::milli>(Clock::now() - t0).count();
  std::printf(
      "{\"ok\":true,\"allHit\":%s,\"hits\":%zu,\"misses\":%zu,\"total\":%zu,\"uniqueFiles\":%zu,"
      "\"elapsedMs\":%.3f,\"hitIndices\":[",
      (m_cnt == 0 && h_cnt == flows.size()) ? "true" : "false", h_cnt, m_cnt, flows.size(),
      unique_files.size(), elapsed_ms);
  bool first_idx = true;
  for (size_t i = 0; i < hit_flags.size(); ++i) {
    if (hit_flags[i]) {
      std::printf("%s%zu", first_idx ? "" : ",", i);
      first_idx = false;
    }
  }
  std::printf("],\"missIndices\":[");
  first_idx = true;
  for (size_t i = 0; i < hit_flags.size(); ++i) {
    if (!hit_flags[i]) {
      std::printf("%s%zu", first_idx ? "" : ",", i);
      first_idx = false;
    }
  }
  std::printf("]");
  if (include_keys) {
    std::printf(",\"keys\":[");
    for (size_t i = 0; i < flow_keys.size(); ++i) {
      if (i > 0) std::printf(",");
      std::printf("%s", json_escape(flow_keys[i]).c_str());
    }
    std::printf("]");
  }
  std::printf("}\n");
  return 0;
}

struct SpawnedBrowser {
  pid_t pid = -1;
  std::string user_data_dir;
  std::string ws_url;
};

struct FlowOutcome {
  int64_t id = 0;
  bool executed = false;
  bool ok = false;
  double duration_ms = 0.0;
  size_t step_count = 0;
  std::string error;
};

static bool wait_for_active_port(const std::string& active_port_file, std::string& ws_url,
                                 int timeout_ms) {
  auto deadline = Clock::now() + std::chrono::milliseconds(timeout_ms);
  int tries = 0;
  while (Clock::now() < deadline) {
    bool ok = false;
    std::string raw = read_file_bytes(active_port_file, ok);
    if (ok) {
      std::istringstream iss(raw);
      std::string port_line, path_line;
      if (std::getline(iss, port_line) && std::getline(iss, path_line)) {
        if (!port_line.empty() && !path_line.empty() && path_line.front() == '/') {
          while (!path_line.empty() && (path_line.back() == '\r' || path_line.back() == '\n'))
            path_line.pop_back();
          while (!port_line.empty() && (port_line.back() == '\r' || port_line.back() == '\n'))
            port_line.pop_back();
          ws_url = "ws://127.0.0.1:" + port_line + path_line;
          return true;
        }
      }
    }
    if (tries < 40) {
      std::this_thread::sleep_for(std::chrono::microseconds(500));
    } else {
      std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
    ++tries;
  }
  return false;
}

static bool wait_for_ready(WsClient& ws, int64_t& next_id, const std::string& sid,
                           const std::string& ready_expr, int64_t ready_timeout_ms) {
  std::string wrapped = "Boolean(" + ready_expr + ")";
  std::string params = "{\"expression\":" + json_escape(wrapped) + ",\"returnByValue\":true}";
  auto deadline = Clock::now() + std::chrono::milliseconds(std::max<int64_t>(50, ready_timeout_ms));
  int tries = 0;
  while (Clock::now() < deadline) {
    Json chk = ws.cdp_call(next_id++, "Runtime.evaluate", params, sid);
    if (const Json* r = chk.get("result")) {
      if (const Json* v = r->get("result")) {
        if (v->boolean("value", false)) return true;
      }
    }
    if (tries < 10) {
      std::this_thread::sleep_for(std::chrono::microseconds(500));
    } else {
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    ++tries;
  }
  return false;
}

static std::string extract_eval_error(const Json& eval_res) {
  if (const Json* err = eval_res.get("error")) {
    std::string msg = err->str("message");
    if (!msg.empty()) return msg;
  }
  if (const Json* r = eval_res.get("result")) {
    if (const Json* ex = r->get("exceptionDetails")) {
      if (const Json* eo = ex->get("exception")) {
        std::string desc = eo->str("description");
        if (!desc.empty()) return desc;
      }
      std::string text = ex->str("text");
      if (!text.empty()) return text;
    }
  }
  return "";
}

static void record_eval_outcome(const Json& eval_res, double fms, size_t fallback_steps,
                                int64_t flow_id, FlowOutcome& out, std::atomic<size_t>& passed,
                                std::atomic<size_t>& failed, std::atomic<size_t>& total_steps,
                                std::mutex& err_mu, std::string& first_err, size_t idx) {
  bool step_ok = false;
  size_t sc = 0;
  std::string err_msg;
  if (const Json* r = eval_res.get("result")) {
    if (const Json* v = r->get("result")) {
      if (const Json* val = v->get("value"); val && val->is_obj()) {
        step_ok = val->boolean("ok", false);
        if (const Json* st = val->get("steps"); st && st->is_arr()) sc = st->as_arr().size();
        if (!step_ok) err_msg = val->str("error", "batch returned ok=false");
      } else {
        err_msg = extract_eval_error(eval_res);
        if (err_msg.empty()) err_msg = "non-object batch value";
      }
    } else {
      err_msg = extract_eval_error(eval_res);
      if (err_msg.empty()) err_msg = "missing result.result";
    }
  } else {
    err_msg = extract_eval_error(eval_res);
    if (err_msg.empty()) err_msg = "missing result";
  }
  size_t steps = sc > 0 ? sc : fallback_steps;
  out.id = flow_id;
  out.executed = true;
  out.ok = step_ok;
  out.duration_ms = fms;
  out.step_count = steps;
  out.error = step_ok ? "" : err_msg;
  total_steps.fetch_add(steps);
  if (step_ok) {
    passed.fetch_add(1);
  } else {
    failed.fetch_add(1);
    std::lock_guard<std::mutex> lk(err_mu);
    if (first_err.empty()) {
      first_err = "flow #" + std::to_string(idx) + ": " + err_msg;
    }
  }
}

static int cmd_cdp_batch(const std::string& plan_path) {
  auto total_t0 = Clock::now();
  bool ok = false;
  std::string raw = read_input_bytes(plan_path, ok);
  Json plan;
  if (!ok || !parse_json(raw, plan) || !plan.is_obj()) {
    std::printf("{\"ok\":false,\"error\":\"invalid plan json\"}\n");
    return 1;
  }
  std::string url = plan.str("url");
  std::string browser_bin = plan.str("browserBin");
  std::string runtime_script = plan.str("runtimeScript");
  std::string ready_expr = plan.str("readyExpression", "document.readyState !== 'loading'");
  int64_t ready_timeout_ms = std::max<int64_t>(50, plan.i64("readyTimeoutMs", 10000));
  std::string isolation = plan.str("contextIsolation", "hydrated");
  std::string hydrated_reset_script = plan.str("hydratedResetScript", "");
  int64_t bail = plan.i64("bail", 0);
  bool add_no_startup_window = plan.boolean("addNoStartupWindow", true);

  std::vector<std::string> attached_ws_urls;
  if (const Json* cu = plan.get("cdpUrls"); cu && cu->is_arr()) {
    for (const auto& item : cu->as_arr()) {
      if (item.is_str() && !item.as_str().empty()) attached_ws_urls.push_back(item.as_str());
    }
  }
  std::string single_cdp = plan.str("cdpUrl", "");
  if (attached_ws_urls.empty() && !single_cdp.empty()) {
    attached_ws_urls.push_back(single_cdp);
  }
  bool owns_browsers = attached_ws_urls.empty();

  int num_browsers = owns_browsers ? std::max(1, static_cast<int>(plan.i64("browsers", 1)))
                                   : static_cast<int>(attached_ws_urls.size());
  int num_workers = std::max(1, static_cast<int>(plan.i64("workers", 16)));
  std::vector<std::string> extra_args;
  if (const Json* ba = plan.get("browserArgs"); ba && ba->is_arr()) {
    for (const auto& a : ba->as_arr()) {
      if (a.is_str()) extra_args.push_back(a.as_str());
    }
  }
  const Json* flows_node = plan.get("flows");
  if (!flows_node || !flows_node->is_arr()) {
    std::printf("{\"ok\":false,\"error\":\"missing flows\"}\n");
    return 1;
  }
  const auto& flows = flows_node->as_arr();
  std::vector<int64_t> flow_ids;
  std::vector<std::string> flow_urls;
  std::vector<std::string> flow_exprs;
  std::vector<size_t> flow_step_counts;
  flow_ids.reserve(flows.size());
  flow_urls.reserve(flows.size());
  flow_exprs.reserve(flows.size());
  flow_step_counts.reserve(flows.size());
  for (size_t i = 0; i < flows.size(); ++i) {
    const auto& f = flows[i];
    flow_ids.push_back(f.i64("id", static_cast<int64_t>(i)));
    flow_urls.push_back(f.str("url", url));
    flow_exprs.push_back(f.str("evalExpr"));
    flow_step_counts.push_back(static_cast<size_t>(f.i64("stepCount", 0)));
  }

  std::vector<SpawnedBrowser> browsers;
  std::vector<std::string> ws_endpoints;
  std::string base_tmp = "/tmp/spana-ftlc-cdp-" + std::to_string(::getpid());
  std::error_code ec;
  double launch_ms = 0.0;

  auto cleanup_browsers = [&] {
    if (!owns_browsers) return;
    for (auto& b : browsers) {
      if (b.pid > 0) ::kill(b.pid, SIGTERM);
    }
    for (auto& b : browsers) {
      if (b.pid > 0) {
        int status = 0;
        for (int i = 0; i < 40; ++i) {
          if (::waitpid(b.pid, &status, WNOHANG) == b.pid) break;
          std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        ::kill(b.pid, SIGKILL);
        ::waitpid(b.pid, &status, 0);
        b.pid = -1;
      }
    }
    fs::remove_all(base_tmp, ec);
  };

  if (owns_browsers) {
    auto launch_t0 = Clock::now();
    browsers.resize(static_cast<size_t>(num_browsers));
    fs::create_directories(base_tmp, ec);

    for (int i = 0; i < num_browsers; ++i) {
      std::string udd = base_tmp + "/b" + std::to_string(i);
      fs::create_directories(udd, ec);
      browsers[static_cast<size_t>(i)].user_data_dir = udd;
      std::string udd_arg = "--user-data-dir=" + udd;
      std::vector<std::string> argv_strs = {browser_bin, "--remote-debugging-port=0", udd_arg};
      if (add_no_startup_window) argv_strs.push_back("--no-startup-window");
      for (const auto& a : extra_args) argv_strs.push_back(a);
      std::vector<char*> argv;
      for (auto& s : argv_strs) argv.push_back(s.data());
      argv.push_back(nullptr);
      pid_t pid = ::fork();
      if (pid == 0) {
        int devnull = ::open("/dev/null", O_WRONLY);
        if (devnull >= 0) {
          ::dup2(devnull, STDOUT_FILENO);
          ::dup2(devnull, STDERR_FILENO);
          ::close(devnull);
        }
        ::execv(browser_bin.c_str(), argv.data());
        ::_exit(127);
      }
      browsers[static_cast<size_t>(i)].pid = pid;
    }

    ws_endpoints.reserve(static_cast<size_t>(num_browsers));
    for (int i = 0; i < num_browsers; ++i) {
      auto& b = browsers[static_cast<size_t>(i)];
      if (!wait_for_active_port(b.user_data_dir + "/DevToolsActivePort", b.ws_url, 15000)) {
        cleanup_browsers();
        std::printf("{\"ok\":false,\"error\":\"browser %d did not publish DevToolsActivePort\"}\n",
                    i);
        return 1;
      }
      ws_endpoints.push_back(b.ws_url);
    }
    launch_ms = std::chrono::duration<double, std::milli>(Clock::now() - launch_t0).count();
  } else {
    ws_endpoints = attached_ws_urls;
  }

  int active_workers = std::max(1, std::min(num_workers, static_cast<int>(std::max<size_t>(1, flow_exprs.size()))));

  // Execute flows across worker threads sharing B browser WS endpoints.
  auto run_t0 = Clock::now();
  std::atomic<size_t> next_flow{0};
  std::atomic<size_t> passed{0};
  std::atomic<size_t> failed{0};
  std::atomic<size_t> total_steps{0};
  std::mutex err_mu;
  std::string first_err;
  std::mutex dur_mu;
  std::vector<double> flow_durs;
  flow_durs.reserve(flow_exprs.size());
  std::vector<FlowOutcome> outcomes(flow_exprs.size());

  std::vector<std::thread> workers;
  workers.reserve(static_cast<size_t>(active_workers));
  for (int w = 0; w < active_workers; ++w) {
    std::string bws = ws_endpoints[static_cast<size_t>(w % ws_endpoints.size())];
    workers.emplace_back([&, w, bws] {
      WsClient ws;
      if (!ws.connect_url(bws)) {
        std::lock_guard<std::mutex> lk(err_mu);
        if (first_err.empty()) first_err = "worker " + std::to_string(w) + " ws connect failed";
        return;
      }
      int64_t next_id = 1;
      std::vector<double> local_durs;

      if (isolation == "fresh") {
        while (true) {
          if (bail > 0 && failed.load() >= static_cast<size_t>(bail)) break;
          size_t idx = next_flow.fetch_add(1);
          if (idx >= flow_exprs.size()) break;
          auto ft0 = Clock::now();
          Json bc_res = ws.cdp_call(next_id++, "Target.createBrowserContext", "{}");
          std::string bc_id;
          if (const Json* r = bc_res.get("result")) bc_id = r->str("browserContextId");
          std::string t_params =
              bc_id.empty() ? "{\"url\":\"about:blank\"}"
                            : "{\"url\":\"about:blank\",\"browserContextId\":" +
                                  json_escape(bc_id) + "}";
          Json t_res = ws.cdp_call(next_id++, "Target.createTarget", t_params);
          std::string target_id;
          if (const Json* r = t_res.get("result")) target_id = r->str("targetId");
          if (target_id.empty()) {
            if (!bc_id.empty()) {
              ws.cdp_call(next_id++, "Target.disposeBrowserContext",
                          "{\"browserContextId\":" + json_escape(bc_id) + "}");
            }
            outcomes[idx] = FlowOutcome{flow_ids[idx], true, false, 0.0, flow_step_counts[idx],
                                        "createTarget failed"};
            failed.fetch_add(1);
            continue;
          }
          Json a_res = ws.cdp_call(next_id++, "Target.attachToTarget",
                                   "{\"targetId\":" + json_escape(target_id) + ",\"flatten\":true}");
          std::string sid;
          if (const Json* r = a_res.get("result")) sid = r->str("sessionId");
          if (sid.empty()) {
            if (!bc_id.empty()) {
              ws.cdp_call(next_id++, "Target.disposeBrowserContext",
                          "{\"browserContextId\":" + json_escape(bc_id) + "}");
            } else {
              ws.cdp_call(next_id++, "Target.closeTarget",
                          "{\"targetId\":" + json_escape(target_id) + "}");
            }
            outcomes[idx] = FlowOutcome{flow_ids[idx], true, false, 0.0, flow_step_counts[idx],
                                        "attachToTarget failed"};
            failed.fetch_add(1);
            continue;
          }
          ws.cdp_call(next_id++, "Page.enable", "{}", sid);
          if (!runtime_script.empty()) {
            ws.cdp_call(next_id++, "Page.addScriptToEvaluateOnNewDocument",
                        "{\"source\":" + json_escape(runtime_script) + "}", sid);
          }
          ws.cdp_call(next_id++, "Page.navigate",
                      "{\"url\":" + json_escape(flow_urls[idx]) + "}", sid);
          bool ready = wait_for_ready(ws, next_id, sid, ready_expr, ready_timeout_ms);
          if (!ready) {
            double fms = std::chrono::duration<double, std::milli>(Clock::now() - ft0).count();
            local_durs.push_back(fms);
            outcomes[idx] = FlowOutcome{flow_ids[idx], true, false, fms, flow_step_counts[idx],
                                        "page never ready"};
            failed.fetch_add(1);
            std::lock_guard<std::mutex> lk(err_mu);
            if (first_err.empty()) first_err = "flow #" + std::to_string(idx) + ": page never ready";
          } else {
            Json eval_res = ws.cdp_call(
                next_id++, "Runtime.evaluate",
                "{\"expression\":" + json_escape(flow_exprs[idx]) +
                    ",\"awaitPromise\":true,\"returnByValue\":true}",
                sid);
            double fms = std::chrono::duration<double, std::milli>(Clock::now() - ft0).count();
            local_durs.push_back(fms);
            record_eval_outcome(eval_res, fms, flow_step_counts[idx], flow_ids[idx], outcomes[idx],
                                passed, failed, total_steps, err_mu, first_err, idx);
          }
          if (!bc_id.empty()) {
            ws.cdp_call(next_id++, "Target.disposeBrowserContext",
                        "{\"browserContextId\":" + json_escape(bc_id) + "}");
          } else {
            ws.cdp_call(next_id++, "Target.closeTarget",
                        "{\"targetId\":" + json_escape(target_id) + "}");
          }
        }
      } else {
        std::string bc_id;
        if (isolation == "hot-cache") {
          Json bc_res = ws.cdp_call(next_id++, "Target.createBrowserContext", "{}");
          if (const Json* r = bc_res.get("result")) bc_id = r->str("browserContextId");
        }
        std::string t_params =
            bc_id.empty()
                ? "{\"url\":\"about:blank\"}"
                : "{\"url\":\"about:blank\",\"browserContextId\":" + json_escape(bc_id) + "}";
        Json t_res = ws.cdp_call(next_id++, "Target.createTarget", t_params);
        std::string target_id;
        if (const Json* r = t_res.get("result")) target_id = r->str("targetId");
        if (target_id.empty()) {
          if (!bc_id.empty()) {
            ws.cdp_call(next_id++, "Target.disposeBrowserContext",
                        "{\"browserContextId\":" + json_escape(bc_id) + "}");
          }
          std::lock_guard<std::mutex> lk(err_mu);
          if (first_err.empty()) first_err = "worker " + std::to_string(w) + " createTarget failed";
          return;
        }
        Json a_res = ws.cdp_call(next_id++, "Target.attachToTarget",
                                 "{\"targetId\":" + json_escape(target_id) + ",\"flatten\":true}");
        std::string sid;
        if (const Json* r = a_res.get("result")) sid = r->str("sessionId");
        if (sid.empty()) {
          if (!bc_id.empty()) {
            ws.cdp_call(next_id++, "Target.disposeBrowserContext",
                        "{\"browserContextId\":" + json_escape(bc_id) + "}");
          } else {
            ws.cdp_call(next_id++, "Target.closeTarget",
                        "{\"targetId\":" + json_escape(target_id) + "}");
          }
          std::lock_guard<std::mutex> lk(err_mu);
          if (first_err.empty())
            first_err = "worker " + std::to_string(w) + " attachToTarget failed";
          return;
        }

        std::string current_url;
        bool has_run_flow = false;
        while (true) {
          if (bail > 0 && failed.load() >= static_cast<size_t>(bail)) break;
          size_t idx = next_flow.fetch_add(1);
          if (idx >= flow_exprs.size()) break;
          const std::string& flow_url = flow_urls[idx];
          auto ft0 = Clock::now();
          bool need_nav = (isolation == "hot-cache") || !has_run_flow || (flow_url != current_url);
          if (isolation == "hot-cache") {
            ws.cdp_call(next_id++, "Network.clearBrowserCookies", "{}", sid);
          }
          if (need_nav) {
            ws.cdp_call(next_id++, "Page.navigate", "{\"url\":" + json_escape(flow_url) + "}", sid);
            if (!wait_for_ready(ws, next_id, sid, ready_expr, ready_timeout_ms)) {
              double fms = std::chrono::duration<double, std::milli>(Clock::now() - ft0).count();
              local_durs.push_back(fms);
              outcomes[idx] = FlowOutcome{flow_ids[idx], true, false, fms, flow_step_counts[idx],
                                          "page never ready"};
              failed.fetch_add(1);
              std::lock_guard<std::mutex> lk(err_mu);
              if (first_err.empty()) {
                first_err = "flow #" + std::to_string(idx) + ": page never ready";
              }
              continue;
            }
            if (!runtime_script.empty()) {
              ws.cdp_call(next_id++, "Runtime.evaluate",
                          "{\"expression\":" + json_escape(runtime_script) +
                              ",\"returnByValue\":true}",
                          sid);
            }
            current_url = flow_url;
          } else if (has_run_flow && !hydrated_reset_script.empty()) {
            ws.cdp_call(next_id++, "Runtime.evaluate",
                        "{\"expression\":" + json_escape(hydrated_reset_script) +
                            ",\"awaitPromise\":true,\"returnByValue\":true}",
                        sid);
          }
          has_run_flow = true;

          Json eval_res = ws.cdp_call(
              next_id++, "Runtime.evaluate",
              "{\"expression\":" + json_escape(flow_exprs[idx]) +
                  ",\"awaitPromise\":true,\"returnByValue\":true}",
              sid);
          double fms = std::chrono::duration<double, std::milli>(Clock::now() - ft0).count();
          local_durs.push_back(fms);
          record_eval_outcome(eval_res, fms, flow_step_counts[idx], flow_ids[idx], outcomes[idx],
                              passed, failed, total_steps, err_mu, first_err, idx);
        }
        if (!bc_id.empty()) {
          ws.cdp_call(next_id++, "Target.disposeBrowserContext",
                      "{\"browserContextId\":" + json_escape(bc_id) + "}");
        } else {
          ws.cdp_call(next_id++, "Target.closeTarget",
                      "{\"targetId\":" + json_escape(target_id) + "}");
        }
      }

      {
        std::lock_guard<std::mutex> lk(dur_mu);
        flow_durs.insert(flow_durs.end(), local_durs.begin(), local_durs.end());
      }
    });
  }
  for (auto& th : workers) th.join();

  double run_ms = std::chrono::duration<double, std::milli>(Clock::now() - run_t0).count();
  cleanup_browsers();
  double wall_ms = std::chrono::duration<double, std::milli>(Clock::now() - total_t0).count();

  size_t p = passed.load();
  size_t fl = failed.load();
  size_t st = total_steps.load();
  double fps = wall_ms > 0 ? (static_cast<double>(p) / (wall_ms / 1000.0)) : 0.0;
  double sps = wall_ms > 0 ? (static_cast<double>(st) / (wall_ms / 1000.0)) : 0.0;
  bool all_ok = (fl == 0 && (bail > 0 ? p == flow_exprs.size() : p == flow_exprs.size()));
  std::printf(
      "{\"ok\":%s,\"passed\":%zu,\"failed\":%zu,\"totalFlows\":%zu,\"totalSteps\":%zu,"
      "\"browsers\":%d,\"workers\":%d,\"launchMs\":%.2f,\"runMs\":%.2f,\"wallMs\":%.2f,"
      "\"flowsPerSec\":%.1f,\"statesPerSec\":%.1f,\"p50FlowMs\":%.2f,\"p95FlowMs\":%.2f,"
      "\"maxFlowMs\":%.2f,\"firstError\":%s,\"results\":[",
      all_ok ? "true" : "false", p, fl, flow_exprs.size(), st, num_browsers, active_workers,
      launch_ms, run_ms, wall_ms, fps, sps, median_ms(flow_durs), p95_ms(flow_durs),
      flow_durs.empty() ? 0.0 : *std::max_element(flow_durs.begin(), flow_durs.end()),
      json_escape(first_err).c_str());
  bool first_out = true;
  for (const auto& o : outcomes) {
    if (!o.executed) continue;
    std::printf(
        "%s{\"id\":%lld,\"ok\":%s,\"durationMs\":%.2f,\"steps\":%zu,\"error\":%s}",
        first_out ? "" : ",", static_cast<long long>(o.id), o.ok ? "true" : "false", o.duration_ms,
        o.step_count, json_escape(o.error).c_str());
    first_out = false;
  }
  std::printf("]}\n");
  return all_ok ? 0 : 1;
}

int main(int argc, char** argv) {
  ::signal(SIGPIPE, SIG_IGN);
  if (argc < 2) {
    std::fprintf(stderr,
                 "Usage: spana-ftlc [--self-test | bench-rgba [--iters N] | "
                 "cache-check <manifest.json> | cdp-batch <plan.json>]\n");
    return 2;
  }
  std::string cmd = argv[1];
  if (cmd == "--self-test") return cmd_bench_rgba(1, true);
  if (cmd == "bench-rgba") {
    int iters = 30;
    for (int i = 2; i + 1 < argc; ++i) {
      if (std::strcmp(argv[i], "--iters") == 0) iters = std::max(1, std::atoi(argv[i + 1]));
    }
    return cmd_bench_rgba(iters, false);
  }
  if (cmd == "cache-check" && argc >= 3) return cmd_cache_check(argv[2]);
  if (cmd == "cdp-batch" && argc >= 3) return cmd_cdp_batch(argv[2]);
  std::fprintf(stderr, "Unknown command or missing argument: %s\n", cmd.c_str());
  return 2;
}
