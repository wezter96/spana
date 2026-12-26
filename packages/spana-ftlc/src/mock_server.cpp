// Standalone native C++23 HTTP/1.1 + in-memory CRUD/RBAC + SSE AI chat emulator
// mirroring benchmarks/scale-matrix/app-server.ts so we can separate browser/driver ceiling
// from Bun/SQLite server overhead.

#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <signal.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

struct Record {
  std::string id;
  std::string workspace;
  std::string state;
  std::string section;
  std::string title;
  int sources;
  std::string status;
};

static std::mutex g_mu;
static std::vector<Record> g_records;
static std::atomic<int> g_next_id{1};
static std::string g_html;

static std::string json_esc(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 2);
  out.push_back('"');
  for (unsigned char c : s) {
    if (c == '"') out += "\\\"";
    else if (c == '\\') out += "\\\\";
    else if (c == '\n') out += "\\n";
    else if (c == '\r') out += "\\r";
    else out.push_back(static_cast<char>(c));
  }
  out.push_back('"');
  return out;
}

static std::string extract_json_str(const std::string& body, const std::string& key) {
  std::string pat = "\"" + key + "\":";
  size_t pos = body.find(pat);
  if (pos == std::string::npos) {
    pat = "\"" + key + "\" :";
    pos = body.find(pat);
  }
  if (pos == std::string::npos) return "";
  pos = body.find('"', pos + pat.size());
  if (pos == std::string::npos) return "";
  ++pos;
  std::string out;
  while (pos < body.size() && body[pos] != '"') {
    if (body[pos] == '\\' && pos + 1 < body.size()) {
      out.push_back(body[pos + 1]);
      pos += 2;
    } else {
      out.push_back(body[pos++]);
    }
  }
  return out;
}

static std::string query_param(const std::string& target, const std::string& key) {
  size_t q = target.find('?');
  if (q == std::string::npos) return "";
  std::string qs = target.substr(q + 1);
  std::string pat = key + "=";
  size_t pos = qs.find(pat);
  while (pos != std::string::npos) {
    if (pos == 0 || qs[pos - 1] == '&') {
      size_t start = pos + pat.size();
      size_t end = qs.find('&', start);
      return qs.substr(start, end == std::string::npos ? std::string::npos : end - start);
    }
    pos = qs.find(pat, pos + 1);
  }
  return "";
}

static std::string to_lower(std::string s) {
  for (auto& c : s) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return s;
}

static void send_all(int fd, const std::string& data) {
  size_t off = 0;
  while (off < data.size()) {
    ssize_t n = ::send(fd, data.data() + off, data.size() - off, MSG_NOSIGNAL);
    if (n <= 0) return;
    off += static_cast<size_t>(n);
  }
}

static void send_resp(int fd, const char* status, const char* ct, const std::string& body,
                      bool keep_alive) {
  std::string hdr = std::string("HTTP/1.1 ") + status + "\r\nContent-Type: " + ct +
                    "\r\nContent-Length: " + std::to_string(body.size()) +
                    "\r\nCache-Control: no-store\r\nConnection: " +
                    (keep_alive ? "keep-alive" : "close") + "\r\n\r\n";
  send_all(fd, hdr);
  if (!body.empty()) send_all(fd, body);
}

static void handle_client(int fd) {
  int one = 1;
  ::setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
  std::string buf;
  buf.reserve(8192);
  char tmp[4096];

  while (true) {
    size_t hdr_end = buf.find("\r\n\r\n");
    while (hdr_end == std::string::npos) {
      ssize_t n = ::recv(fd, tmp, sizeof(tmp), 0);
      if (n <= 0) {
        ::close(fd);
        return;
      }
      buf.append(tmp, static_cast<size_t>(n));
      hdr_end = buf.find("\r\n\r\n");
    }
    std::string hdr_block = buf.substr(0, hdr_end);
    size_t line_end = hdr_block.find("\r\n");
    std::string req_line = hdr_block.substr(0, line_end);
    size_t sp1 = req_line.find(' ');
    size_t sp2 = req_line.find(' ', sp1 == std::string::npos ? 0 : sp1 + 1);
    if (sp1 == std::string::npos || sp2 == std::string::npos) {
      ::close(fd);
      return;
    }
    std::string method = req_line.substr(0, sp1);
    std::string target = req_line.substr(sp1 + 1, sp2 - sp1 - 1);

    size_t content_len = 0;
    bool keep_alive = true;
    std::string role = "admin";
    size_t pos = line_end == std::string::npos ? hdr_block.size() : line_end + 2;
    while (pos < hdr_block.size()) {
      size_t nl = hdr_block.find("\r\n", pos);
      std::string line = hdr_block.substr(pos, nl == std::string::npos ? std::string::npos : nl - pos);
      size_t col = line.find(':');
      if (col != std::string::npos) {
        std::string k = to_lower(line.substr(0, col));
        std::string v = line.substr(col + 1);
        while (!v.empty() && v.front() == ' ') v.erase(v.begin());
        if (k == "content-length") content_len = static_cast<size_t>(std::strtoull(v.c_str(), nullptr, 10));
        else if (k == "connection" && to_lower(v) == "close") keep_alive = false;
        else if (k == "x-role") role = to_lower(v);
      }
      if (nl == std::string::npos) break;
      pos = nl + 2;
    }

    size_t total_need = hdr_end + 4 + content_len;
    while (buf.size() < total_need) {
      ssize_t n = ::recv(fd, tmp, sizeof(tmp), 0);
      if (n <= 0) {
        ::close(fd);
        return;
      }
      buf.append(tmp, static_cast<size_t>(n));
    }
    std::string body = buf.substr(hdr_end + 4, content_len);
    buf.erase(0, total_need);

    std::string path = target.substr(0, target.find('?'));
    if (path == "/" || path.empty()) {
      send_resp(fd, "200 OK", "text/html; charset=utf-8", g_html, keep_alive);
    } else if (path == "/favicon.ico") {
      send_resp(fd, "204 No Content", "text/plain", "", keep_alive);
    } else if (path == "/api/contexts" && method == "GET") {
      std::string ws = query_param(target, "workspace");
      std::string st = query_param(target, "state");
      std::string json = "{\"items\":[";
      bool first = true;
      {
        std::lock_guard<std::mutex> lk(g_mu);
        for (const auto& r : g_records) {
          if (!ws.empty() && r.workspace != ws) continue;
          if (!st.empty() && st != "populated" && st != "enterprise" && r.state != st) {
            if (st == "empty") continue;
            if (st == "seeded" && r.state != "seeded") continue;
            if (st == "archived" && r.state != "archived") continue;
          }
          if (!first) json.push_back(',');
          first = false;
          json += "{\"id\":" + json_esc(r.id) + ",\"workspace\":" + json_esc(r.workspace) +
                  ",\"state\":" + json_esc(r.state) + ",\"section\":" + json_esc(r.section) +
                  ",\"title\":" + json_esc(r.title) + ",\"sources\":" + std::to_string(r.sources) +
                  ",\"status\":" + json_esc(r.status) + "}";
        }
      }
      json += "]}";
      send_resp(fd, "200 OK", "application/json", json, keep_alive);
    } else if (path == "/api/contexts" && method == "POST") {
      if (role != "admin" && role != "editor") {
        send_resp(fd, "403 Forbidden", "application/json", "{\"error\":\"forbidden\"}", keep_alive);
      } else {
        std::string title = extract_json_str(body, "title");
        std::string ws = extract_json_str(body, "workspace");
        std::string section = extract_json_str(body, "section");
        if (section.empty()) section = "Brand Context";
        if (ws.empty()) ws = "weyland";
        std::string id = "ctx-" + std::to_string(g_next_id.fetch_add(1));
        {
          std::lock_guard<std::mutex> lk(g_mu);
          g_records.push_back({id, ws, "seeded", section, title, 1, "active"});
        }
        std::string json = "{\"id\":" + json_esc(id) + ",\"workspace\":" + json_esc(ws) +
                           ",\"section\":" + json_esc(section) + ",\"title\":" + json_esc(title) +
                           ",\"sources\":1,\"status\":\"active\"}";
        send_resp(fd, "201 Created", "application/json", json, keep_alive);
      }
    } else if (path == "/api/chat" && method == "POST") {
      std::string sse =
          "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"search_context\",\"arguments\":\"{}\"}}]}}]}\n\n"
          "data: {\"choices\":[{\"delta\":{\"content\":\"Summary ready [Source 1].\"}}]}\n\n"
          "data: [DONE]\n\n";
      send_resp(fd, "200 OK", "text/event-stream", sse, keep_alive);
    } else {
      send_resp(fd, "200 OK", "application/json", "{\"ok\":true}", keep_alive);
    }

    if (!keep_alive) break;
  }
  ::close(fd);
}

int main(int argc, char** argv) {
  ::signal(SIGPIPE, SIG_IGN);
  if (argc < 2) {
    std::fprintf(stderr, "Usage: spana-ftlc-server <html-file>\n");
    return 2;
  }
  std::ifstream f(argv[1], std::ios::binary);
  if (!f) {
    std::fprintf(stderr, "Cannot open html file: %s\n", argv[1]);
    return 1;
  }
  std::ostringstream ss;
  ss << f.rdbuf();
  g_html = ss.str();

  g_records = {
      {"ctx-audience", "weyland", "seeded", "Audience", "Colonial engineers & flight leads", 4, "active"},
      {"ctx-company", "weyland", "seeded", "Company", "Atmospheric processing division", 6, "active"},
      {"ctx-strategy", "weyland", "populated", "Strategy", "Deep-space logistics messaging", 9, "active"},
      {"ctx-ty-1", "tyrell", "seeded", "Audience", "Bio-robotics researchers", 5, "active"},
      {"ctx-st-1", "stark", "seeded", "Audience", "Clean-energy R&D teams", 3, "active"},
      {"ctx-cy-1", "cyberdyne", "seeded", "Audience", "Autonomous defense labs", 4, "active"},
  };

  int srv = ::socket(AF_INET, SOCK_STREAM, 0);
  int one = 1;
  ::setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = ::htonl(INADDR_LOOPBACK);
  addr.sin_port = 0;
  if (::bind(srv, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0 || ::listen(srv, 256) != 0) {
    std::fprintf(stderr, "bind/listen failed\n");
    return 1;
  }
  socklen_t alen = sizeof(addr);
  ::getsockname(srv, reinterpret_cast<sockaddr*>(&addr), &alen);
  int port = ntohs(addr.sin_port);
  std::printf("http://127.0.0.1:%d\n", port);
  std::fflush(stdout);

  while (true) {
    int cfd = ::accept(srv, nullptr, nullptr);
    if (cfd < 0) continue;
    std::thread(handle_client, cfd).detach();
  }
}
