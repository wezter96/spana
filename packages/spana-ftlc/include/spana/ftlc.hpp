#pragma once
// Header-only C++23 / FTLC builder SDK for constructing zero-JS `spana-ftlc cdp-batch` plans.

#include <cstdint>
#include <cstdio>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace spana {

inline std::string escape_json(std::string_view s) {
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

class Selector {
 public:
  static Selector test_id(std::string_view id) {
    return Selector("{\"testID\":" + escape_json(id) + "}");
  }
  static Selector css(std::string_view sel) {
    return Selector("{\"css\":" + escape_json(sel) + "}");
  }
  static Selector text(std::string_view value, bool exact = false) {
    std::string out = "{\"text\":" + escape_json(value);
    if (exact) out += ",\"exact\":true";
    out.push_back('}');
    return Selector(std::move(out));
  }
  static Selector role(std::string_view r, std::string_view name = "") {
    std::string out = "{\"role\":" + escape_json(r);
    if (!name.empty()) out += ",\"name\":" + escape_json(name);
    out.push_back('}');
    return Selector(std::move(out));
  }
  static Selector label(std::string_view value) {
    return Selector("{\"label\":" + escape_json(value) + "}");
  }
  static Selector raw_json(std::string json) { return Selector(std::move(json)); }

  const std::string& to_json() const { return json_; }

 private:
  explicit Selector(std::string json) : json_(std::move(json)) {}
  std::string json_;
};

class BatchBuilder {
 public:
  BatchBuilder& evaluate(std::string_view expr, std::string_view label = "") {
    std::string op = "{\"op\":\"evaluate\",\"expr\":" + escape_json(expr);
    if (!label.empty()) op += ",\"label\":" + escape_json(label);
    op.push_back('}');
    ops_.push_back(std::move(op));
    return *this;
  }

  BatchBuilder& tap(const Selector& sel, int timeout_ms = 0) {
    std::string op = "{\"op\":\"tap\",\"selector\":" + sel.to_json();
    append_timeout(op, timeout_ms);
    op.push_back('}');
    ops_.push_back(std::move(op));
    return *this;
  }

  BatchBuilder& fill(const Selector& sel, std::string_view text, int timeout_ms = 0) {
    std::string op = "{\"op\":\"fill\",\"selector\":" + sel.to_json() +
                     ",\"text\":" + escape_json(text);
    append_timeout(op, timeout_ms);
    op.push_back('}');
    ops_.push_back(std::move(op));
    return *this;
  }

  BatchBuilder& press_key(std::string_view key, const Selector* sel = nullptr) {
    std::string op = "{\"op\":\"pressKey\",\"key\":" + escape_json(key);
    if (sel) op += ",\"selector\":" + sel->to_json();
    op.push_back('}');
    ops_.push_back(std::move(op));
    return *this;
  }

  BatchBuilder& expect_visible(const Selector& sel, int timeout_ms = 0) {
    return push_simple("expectVisible", sel, timeout_ms);
  }

  BatchBuilder& expect_hidden(const Selector& sel, int timeout_ms = 0) {
    return push_simple("expectHidden", sel, timeout_ms);
  }

  BatchBuilder& expect_enabled(const Selector& sel, int timeout_ms = 0) {
    return push_simple("expectEnabled", sel, timeout_ms);
  }

  BatchBuilder& expect_disabled(const Selector& sel, int timeout_ms = 0) {
    return push_simple("expectDisabled", sel, timeout_ms);
  }

  BatchBuilder& expect_text(const Selector& sel, std::string_view text, bool exact = false,
                            int timeout_ms = 0) {
    std::string op = "{\"op\":\"expectText\",\"selector\":" + sel.to_json() +
                     ",\"text\":" + escape_json(text);
    if (exact) op += ",\"exact\":true";
    append_timeout(op, timeout_ms);
    op.push_back('}');
    ops_.push_back(std::move(op));
    return *this;
  }

  BatchBuilder& expect_value(const Selector& sel, std::string_view value, int timeout_ms = 0) {
    std::string op = "{\"op\":\"expectValue\",\"selector\":" + sel.to_json() +
                     ",\"value\":" + escape_json(value);
    append_timeout(op, timeout_ms);
    op.push_back('}');
    ops_.push_back(std::move(op));
    return *this;
  }

  BatchBuilder& expect_count(const Selector& sel, int count, int timeout_ms = 0) {
    std::string op = "{\"op\":\"expectCount\",\"selector\":" + sel.to_json() +
                     ",\"count\":" + std::to_string(count);
    append_timeout(op, timeout_ms);
    op.push_back('}');
    ops_.push_back(std::move(op));
    return *this;
  }

  size_t size() const { return ops_.size(); }

  std::string build_eval_expr(int default_timeout_ms = 5000) const {
    std::string expr = "window.__spanaRt.runBatch([";
    for (size_t i = 0; i < ops_.size(); ++i) {
      if (i > 0) expr.push_back(',');
      expr += ops_[i];
    }
    expr += "]," + std::to_string(default_timeout_ms) + ")";
    return expr;
  }

 private:
  std::vector<std::string> ops_;

  static void append_timeout(std::string& out, int timeout_ms) {
    if (timeout_ms > 0) out += ",\"timeoutMs\":" + std::to_string(timeout_ms);
  }

  BatchBuilder& push_simple(std::string_view op_name, const Selector& sel, int timeout_ms) {
    std::string op = "{\"op\":\"" + std::string(op_name) + "\",\"selector\":" + sel.to_json();
    append_timeout(op, timeout_ms);
    op.push_back('}');
    ops_.push_back(std::move(op));
    return *this;
  }
};

struct FlowPlanEntry {
  int64_t id = 0;
  std::string url;
  std::string eval_expr;
  size_t step_count = 0;
};

class PlanBuilder {
 public:
  PlanBuilder& url(std::string u) {
    url_ = std::move(u);
    return *this;
  }
  PlanBuilder& browser_bin(std::string bin) {
    browser_bin_ = std::move(bin);
    return *this;
  }
  PlanBuilder& add_browser_arg(std::string arg) {
    browser_args_.push_back(std::move(arg));
    return *this;
  }
  PlanBuilder& add_cdp_url(std::string ws_url) {
    cdp_urls_.push_back(std::move(ws_url));
    return *this;
  }
  PlanBuilder& browsers(int count) {
    browsers_ = count;
    return *this;
  }
  PlanBuilder& workers(int count) {
    workers_ = count;
    return *this;
  }
  PlanBuilder& bail(int limit) {
    bail_ = limit;
    return *this;
  }
  PlanBuilder& context_isolation(std::string mode) {
    context_isolation_ = std::move(mode);
    return *this;
  }
  PlanBuilder& hydrated_reset_script(std::string script) {
    hydrated_reset_script_ = std::move(script);
    return *this;
  }
  PlanBuilder& ready_expression(std::string expr) {
    ready_expression_ = std::move(expr);
    return *this;
  }
  PlanBuilder& ready_timeout_ms(int ms) {
    ready_timeout_ms_ = ms;
    return *this;
  }
  PlanBuilder& runtime_script(std::string script) {
    runtime_script_ = std::move(script);
    return *this;
  }
  PlanBuilder& add_no_startup_window(bool enabled) {
    add_no_startup_window_ = enabled;
    return *this;
  }

  PlanBuilder& add_flow(int64_t id, const BatchBuilder& batch, int default_timeout_ms = 5000,
                        std::string flow_url = "") {
    flows_.push_back(FlowPlanEntry{
        .id = id,
        .url = std::move(flow_url),
        .eval_expr = batch.build_eval_expr(default_timeout_ms),
        .step_count = batch.size(),
    });
    return *this;
  }

  std::string to_json() const {
    std::string out = "{";
    out += "\"url\":" + escape_json(url_);
    out += ",\"browserBin\":" + escape_json(browser_bin_);
    out += ",\"browsers\":" + std::to_string(browsers_);
    out += ",\"workers\":" + std::to_string(workers_);
    out += ",\"bail\":" + std::to_string(bail_);
    out += ",\"contextIsolation\":" + escape_json(context_isolation_);
    out += ",\"hydratedResetScript\":" + escape_json(hydrated_reset_script_);
    out += ",\"readyExpression\":" + escape_json(ready_expression_);
    out += ",\"readyTimeoutMs\":" + std::to_string(ready_timeout_ms_);
    out += ",\"addNoStartupWindow\":" + std::string(add_no_startup_window_ ? "true" : "false");
    out += ",\"runtimeScript\":" + escape_json(runtime_script_);
    if (!browser_args_.empty()) {
      out += ",\"browserArgs\":[";
      for (size_t i = 0; i < browser_args_.size(); ++i) {
        if (i > 0) out.push_back(',');
        out += escape_json(browser_args_[i]);
      }
      out.push_back(']');
    }
    if (!cdp_urls_.empty()) {
      out += ",\"cdpUrls\":[";
      for (size_t i = 0; i < cdp_urls_.size(); ++i) {
        if (i > 0) out.push_back(',');
        out += escape_json(cdp_urls_[i]);
      }
      out.push_back(']');
    }
    out += ",\"flows\":[";
    for (size_t i = 0; i < flows_.size(); ++i) {
      if (i > 0) out.push_back(',');
      const auto& f = flows_[i];
      out += "{\"id\":" + std::to_string(f.id);
      if (!f.url.empty()) out += ",\"url\":" + escape_json(f.url);
      out += ",\"evalExpr\":" + escape_json(f.eval_expr);
      out += ",\"stepCount\":" + std::to_string(f.step_count);
      out.push_back('}');
    }
    out += "]}";
    return out;
  }

 private:
  std::string url_;
  std::string browser_bin_;
  std::vector<std::string> browser_args_;
  std::vector<std::string> cdp_urls_;
  int browsers_ = 1;
  int workers_ = 8;
  int bail_ = 0;
  std::string context_isolation_ = "hydrated";
  std::string hydrated_reset_script_;
  std::string ready_expression_ = "document.readyState !== 'loading'";
  int ready_timeout_ms_ = 10000;
  bool add_no_startup_window_ = true;
  std::string runtime_script_;
  std::vector<FlowPlanEntry> flows_;
};

}  // namespace spana
