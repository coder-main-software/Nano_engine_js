// ============================================================================
//  FramePace (fps)  引擎层的帧时间稳定器，单文件  (๑•̀ㅂ•́)و✧
//
//  里面有：预算调速、优先级任务池、显存双代 LRU、并行组批、
//          异步编译着色器、采样标记、上传环、延迟回收
//
//  用法：这个文件编一次就行；想当头文件用就定义 FPS_SINGLE_HEADER
//  发版：-DFPS_SHIPPING=1，诊断全关，标记宏变空
//  自检：-DFPS_SINGLE_MAIN
// ============================================================================
#pragma once

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <memory>
#include <mutex>
#include <span>
#include <string>
#include <thread>
#include <tuple>
#include <unordered_map>
#include <utility>
#include <vector>

namespace fps {

constexpr uint32_t kVersion = 210;

// ======== 诊断 ========
#if defined(FPS_SHIPPING) && FPS_SHIPPING
#define FPS_ASSERT(c) ((void)0)
#else
#define FPS_ASSERT(c)                                                          \
    do {                                                                       \
        if (!(c)) {                                                            \
            std::fprintf(stderr, "[fps] assert %s @ %s:%d\n", #c, __FILE__, __LINE__); \
            std::abort();                                                      \
        }                                                                      \
    } while (0)
#endif

#if defined(_MSC_VER)
#define FPS_NODISCARD [[nodiscard]]
#else
#define FPS_NODISCARD __attribute__((warn_unused_result))
#endif

// ======== 采样标记 ========
#define FPS_PROFILER_NONE 0
#define FPS_PROFILER_BUILTIN 1
#define FPS_PROFILER_TRACY 2
#define FPS_PROFILER_OPTICK 3
#define FPS_PROFILER_SUPERLUMINAL 4

#ifndef FPS_PROFILER
#if defined(FPS_SHIPPING) && FPS_SHIPPING
#define FPS_PROFILER FPS_PROFILER_NONE
#else
#define FPS_PROFILER FPS_PROFILER_BUILTIN
#endif
#endif

namespace prof {
class Scope;
void plot(const char* name, double v);
void frame();
void mem(size_t bytes);
void emit(const char* name, uint64_t dur, uint8_t kind, uint64_t value);
}  // namespace prof

#define FPS_CONCAT_(a, b) a##b
#define FPS_CONCAT(a, b) FPS_CONCAT_(a, b)

#if FPS_PROFILER == FPS_PROFILER_TRACY
#include <tracy/Tracy.hpp>
#define FPS_PROFILE_SCOPE(name) ZoneScopedN(name)
#define FPS_PROFILE_FUNCTION() ZoneScoped
#define FPS_PROFILE_PLOT(name, v) TracyPlot(name, double(v))
#define FPS_PROFILE_FRAME() FrameMark
#define FPS_PROFILE_MEM(b) TracyMemAlloc(reinterpret_cast<void*>(0x1), size_t(b))
#define FPS_PROFILE_LOCK(m) LockMark(m)
#elif FPS_PROFILER == FPS_PROFILER_OPTICK
#include <optick.h>
#define FPS_PROFILE_SCOPE(name) OPTICK_EVENT(name)
#define FPS_PROFILE_FUNCTION() OPTICK_EVENT(__FUNCTION__)
#define FPS_PROFILE_PLOT(name, v) OPTICK_TAG(name, double(v))
#define FPS_PROFILE_FRAME() OPTICK_FRAME("main")
#define FPS_PROFILE_MEM(b) (void)(b)
#define FPS_PROFILE_LOCK(m) OPTICK_TAG("lock", 1)
#elif FPS_PROFILER == FPS_PROFILER_SUPERLUMINAL
#include <Superluminal/PerformanceAPI.h>
#define FPS_PROFILE_SCOPE(name) PERFORMANCEAPI_INSTRUMENT(name)
#define FPS_PROFILE_FUNCTION() PERFORMANCEAPI_INSTRUMENT(__FUNCTION__)
#define FPS_PROFILE_PLOT(name, v) (void)(v)
#define FPS_PROFILE_FRAME() PerformanceAPI_MarkFrame("frame")
#define FPS_PROFILE_MEM(b) (void)(b)
#define FPS_PROFILE_LOCK(m) (void)(m)
#elif FPS_PROFILER == FPS_PROFILER_BUILTIN
#define FPS_PROFILE_SCOPE(name) ::fps::prof::Scope FPS_CONCAT(_fpsSc_, __LINE__)(name)
#define FPS_PROFILE_FUNCTION() FPS_PROFILE_SCOPE(__FUNCTION__)
#define FPS_PROFILE_PLOT(name, v) ::fps::prof::plot(name, double(v))
#define FPS_PROFILE_FRAME() ::fps::prof::frame()
#define FPS_PROFILE_MEM(b) ::fps::prof::mem(size_t(b))
#define FPS_PROFILE_LOCK(m) (void)(m)
#else
#define FPS_PROFILE_SCOPE(name) ((void)0)
#define FPS_PROFILE_FUNCTION() ((void)0)
#define FPS_PROFILE_PLOT(name, v) ((void)0)
#define FPS_PROFILE_FRAME() ((void)0)
#define FPS_PROFILE_MEM(b) ((void)0)
#define FPS_PROFILE_LOCK(m) ((void)(m))
#endif

// ======== 数学 ========
struct Vec3 {
    float x = 0, y = 0, z = 0;
    constexpr Vec3() = default;
    constexpr Vec3(float a, float b, float c) : x(a), y(b), z(c) {}
    Vec3 operator+(const Vec3& o) const { return {x + o.x, y + o.y, z + o.z}; }
    Vec3 operator-(const Vec3& o) const { return {x - o.x, y - o.y, z - o.z}; }
    Vec3 operator*(float s) const { return {x * s, y * s, z * s}; }
    float dot(const Vec3& o) const { return x * o.x + y * o.y + z * o.z; }
    float length() const { return std::sqrt(dot(*this)); }
};

struct AABB {
    Vec3 mn, mx;
    Vec3 center() const { return (mn + mx) * 0.5f; }
    float radius() const { return (mx - mn).length() * 0.5f; }
    AABB grown(float r) const { return {{mn.x - r, mn.y - r, mn.z - r}, {mx.x + r, mx.y + r, mx.z + r}}; }
};

// 列主序，下标是 m[col * 4 + row]
struct Mat4 {
    float m[16] = {1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1};
    float at(int r, int c) const { return m[c * 4 + r]; }
};

struct Plane {
    Vec3 n;
    float d = 0;
    void normalize() {
        const float l = n.length();
        if (l > 1e-8f) { n = n * (1.0f / l); d /= l; }
    }
};

struct Frustum {
    Plane p[6];
    static Frustum fromViewProj(const Mat4& vp) {
        Frustum f;
        const Vec3 r0{vp.at(0,0), vp.at(0,1), vp.at(0,2)};
        const Vec3 r1{vp.at(1,0), vp.at(1,1), vp.at(1,2)};
        const Vec3 r2{vp.at(2,0), vp.at(2,1), vp.at(2,2)};
        const Vec3 r3{vp.at(3,0), vp.at(3,1), vp.at(3,2)};
        const float d0 = vp.at(0,3), d1 = vp.at(1,3), d2 = vp.at(2,3), d3 = vp.at(3,3);
        f.p[0] = {r3 + r0, d3 + d0};
        f.p[1] = {r3 - r0, d3 - d0};
        f.p[2] = {r3 + r1, d3 + d1};
        f.p[3] = {r3 - r1, d3 - d1};
        f.p[4] = {r3 + r2, d3 + d2};
        f.p[5] = {r3 - r2, d3 - d2};
        for (auto& pl : f.p) pl.normalize();
        return f;
    }
    bool intersects(const AABB& b) const {
        for (const auto& pl : p) {
            const Vec3 v{pl.n.x >= 0 ? b.mx.x : b.mn.x,
                         pl.n.y >= 0 ? b.mx.y : b.mn.y,
                         pl.n.z >= 0 ? b.mx.z : b.mn.z};
            if (pl.n.dot(v) + pl.d < 0.0f) return false;
        }
        return true;
    }
};

// ======== 时钟 ========
inline double nowMs() {
    using clk = std::chrono::steady_clock;
    static const auto t0 = clk::now();
    return std::chrono::duration<double, std::milli>(clk::now() - t0).count();
}

// ======== 无锁 MPMC 环 ========
template <class T, size_t Cap>
class MpmcRing {
    static_assert((Cap & (Cap - 1)) == 0, "Cap 必须是 2 的幂");
    struct Cell {
        std::atomic<size_t> seq;
        T data;
    };
public:
    MpmcRing() {
        for (size_t i = 0; i < Cap; ++i) cells_[i].seq.store(i, std::memory_order_relaxed);
    }
    bool push(const T& v) {
        size_t pos = enq_.load(std::memory_order_relaxed);
        for (;;) {
            Cell& c = cells_[pos & (Cap - 1)];
            const size_t s = c.seq.load(std::memory_order_acquire);
            const intptr_t diff = static_cast<intptr_t>(s) - static_cast<intptr_t>(pos);
            if (diff == 0) {
                if (enq_.compare_exchange_weak(pos, pos + 1, std::memory_order_relaxed)) {
                    c.data = v;
                    c.seq.store(pos + 1, std::memory_order_release);
                    return true;
                }
            } else if (diff < 0) {
                return false;
            } else {
                pos = enq_.load(std::memory_order_relaxed);
            }
        }
    }
    bool pop(T& out) {
        size_t pos = deq_.load(std::memory_order_relaxed);
        for (;;) {
            Cell& c = cells_[pos & (Cap - 1)];
            const size_t s = c.seq.load(std::memory_order_acquire);
            const intptr_t diff = static_cast<intptr_t>(s) - static_cast<intptr_t>(pos + 1);
            if (diff == 0) {
                if (deq_.compare_exchange_weak(pos, pos + 1, std::memory_order_relaxed)) {
                    out = c.data;
                    c.seq.store(pos + Cap, std::memory_order_release);
                    return true;
                }
            } else if (diff < 0) {
                return false;
            } else {
                pos = deq_.load(std::memory_order_relaxed);
            }
        }
    }
    bool empty() const {
        return enq_.load(std::memory_order_relaxed) == deq_.load(std::memory_order_relaxed);
    }
    static constexpr size_t capacity() { return Cap; }
private:
    alignas(64) std::atomic<size_t> enq_{0};
    alignas(64) std::atomic<size_t> deq_{0};
    alignas(64) Cell cells_[Cap];
};

// ======== 采样实现 ========
namespace prof {

enum Kind : uint8_t { Zone = 0, Plot, Frame, MemHost, MemVram };

struct Event {
    uint64_t ts = 0, dur = 0, value = 0;
    uint8_t kind = Zone;
    const char* name = nullptr;
    uint32_t tid = 0;
};

namespace detail {
struct State {
    std::atomic<bool> on{false};
    MpmcRing<Event, 1u << 15> ring;
    std::atomic<uint32_t> dropped{0};
    std::atomic<uint32_t> count{0};
    std::atomic<uint32_t> nextTid{1};
    std::string name;
    std::mutex dumpMutex;
};
inline State& st() { static State s; return s; }
inline uint32_t tid() {
    thread_local uint32_t t = 0;
    if (!t) t = st().nextTid.fetch_add(1, std::memory_order_relaxed);
    return t;
}
}  // namespace detail

inline bool enabled() { return detail::st().on.load(std::memory_order_acquire); }
inline void start(const char* n) { detail::st().name = n ? n : "session"; detail::st().on.store(true); }
inline void stop() { detail::st().on.store(false); }

inline void emit(const char* name, uint64_t dur, uint8_t kind, uint64_t value) {
    if (!enabled()) return;
    Event e;
    e.ts = static_cast<uint64_t>(nowMs() * 1000.0);
    e.dur = dur; e.value = value; e.kind = kind; e.name = name; e.tid = detail::tid();
    if (detail::st().ring.push(e)) detail::st().count.fetch_add(1, std::memory_order_relaxed);
    else detail::st().dropped.fetch_add(1, std::memory_order_relaxed);
}

inline void plot(const char* name, double v) { emit(name, 0, Plot, static_cast<uint64_t>(v * 1000.0)); }
inline void frame() { emit("frame", 0, Frame, 0); }
inline void mem(size_t b) { emit("host_alloc", 0, MemHost, b); }

inline uint32_t pending() { return detail::st().count.load(std::memory_order_relaxed); }
inline uint32_t dropped() { return detail::st().dropped.load(std::memory_order_relaxed); }

inline bool dumpTrace(const std::string& path) {
    std::lock_guard<std::mutex> lk(detail::st().dumpMutex);
    FILE* f = std::fopen(path.c_str(), "wb");
    if (!f) return false;
    std::fprintf(f, "{\"displayTimeUnit\":\"ms\",\"traceEvents\":[");
    Event e;
    bool first = true;
    while (detail::st().ring.pop(e)) {
        if (!first) std::fputc(',', f);
        first = false;
        switch (e.kind) {
            case Zone:
                std::fprintf(f, "{\"ph\":\"X\",\"name\":\"%s\",\"ts\":%llu,\"dur\":%llu,\"tid\":%u}",
                             e.name ? e.name : "?", (unsigned long long)e.ts,
                             (unsigned long long)e.dur, e.tid);
                break;
            case Frame:
                std::fprintf(f, "{\"ph\":\"i\",\"name\":\"frame\",\"ts\":%llu,\"tid\":%u}",
                             (unsigned long long)e.ts, e.tid);
                break;
            case Plot:
                std::fprintf(f, "{\"ph\":\"C\",\"name\":\"%s\",\"ts\":%llu,\"args\":{\"v\":%.3f}}",
                             e.name ? e.name : "?", (unsigned long long)e.ts, double(e.value) / 1000.0);
                break;
            default:
                std::fprintf(f, "{\"ph\":\"C\",\"name\":\"%s\",\"ts\":%llu,\"args\":{\"bytes\":%llu}}",
                             e.name ? e.name : "?", (unsigned long long)e.ts, (unsigned long long)e.value);
                break;
        }
    }
    std::fprintf(f, "]}\n");
    std::fclose(f);
    return true;
}

inline void reset() {
    Event e;
    while (detail::st().ring.pop(e)) {}
    detail::st().dropped.store(0);
    detail::st().count.store(0);
}

class Scope {
public:
    explicit Scope(const char* n) : name_(n), t0_(nowMs()) {}
    ~Scope() { if (enabled()) emit(name_, static_cast<uint64_t>((nowMs() - t0_) * 1000.0), Zone, 0); }
    Scope(const Scope&) = delete;
    Scope& operator=(const Scope&) = delete;
private:
    const char* name_;
    double t0_;
};

}  // namespace prof

// ======== 帧预算调速器 ========
class FrameGovernor {
public:
    enum Phase : uint32_t { Sim = 0, Cull, Stream, Render, Submit, PhaseCount };

    struct FrameRecord {
        double frameMs = 0;
        float phase[PhaseCount] = {};
        float quality = 1.0f;
        bool hitch = false;
    };

    explicit FrameGovernor(float targetFps = 60.0f, uint32_t history = 240)
        : targetMs_(1000.0f / std::max(1.0f, targetFps)), records_(history) {}

    void beginFrame() { cur_ = FrameRecord{}; cur_.frameMs = nowMs(); }
    void add(Phase p, float ms) { cur_.phase[p] += ms; }

    void endFrame() {
        const double t = nowMs();
        cur_.frameMs = t - cur_.frameMs;
        cur_.quality = quality_.load(std::memory_order_relaxed);
        const float med = medianMs();
        cur_.hitch = filled_ > 8 && cur_.frameMs > std::max<double>(med * 2.0, targetMs_ * 1.6);
        if (cur_.hitch) hitches_.fetch_add(1, std::memory_order_relaxed);

        records_[cursor_] = cur_;
        cursor_ = (cursor_ + 1) % static_cast<uint32_t>(records_.size());
        if (filled_ < records_.size()) ++filled_;
        evaluate();
    }

    float targetMs() const { return targetMs_; }
    float budgetMs(Phase p) const {
        static constexpr float kFrac[PhaseCount] = {0.25f, 0.05f, 0.15f, 0.45f, 0.10f};
        return targetMs_ * kFrac[p] * quality_.load(std::memory_order_relaxed);
    }
    float qualityScale() const { return quality_.load(std::memory_order_relaxed); }
    float medianMs() const { return percentile(0.50f); }
    float p95Ms() const { return percentile(0.95f); }
    uint32_t hitchCount() const { return hitches_.load(std::memory_order_relaxed); }

    bool dumpCsv(const std::string& path) const {
        std::lock_guard<std::mutex> lk(dumpMutex_);
        FILE* f = std::fopen(path.c_str(), "wb");
        if (!f) return false;
        std::fprintf(f, "frame_ms,sim,cull,stream,render,submit,quality,hitch\n");
        for (uint32_t i = 0; i < filled_; ++i) {
            const auto& r = records_[i];
            std::fprintf(f, "%.3f,%.3f,%.3f,%.3f,%.3f,%.3f,%.3f,%d\n", r.frameMs, r.phase[Sim],
                         r.phase[Cull], r.phase[Stream], r.phase[Render], r.phase[Submit],
                         r.quality, r.hitch ? 1 : 0);
        }
        std::fclose(f);
        return true;
    }

private:
    void evaluate() {
        if (filled_ < 16) return;
        const float want = std::clamp(targetMs_ / std::max(p95Ms(), 0.001f), 0.35f, 1.0f);
        const float cur = quality_.load(std::memory_order_relaxed);
        quality_.store(cur + (want - cur) * (want < cur ? 0.15f : 0.04f));
    }

    float percentile(float q) const {
        if (!filled_) return targetMs_;
        std::vector<float> v;
        v.reserve(filled_);
        for (uint32_t i = 0; i < filled_; ++i) v.push_back(static_cast<float>(records_[i].frameMs));
        const size_t k = std::min(v.size() - 1, static_cast<size_t>(v.size() * q));
        std::nth_element(v.begin(), v.begin() + k, v.end());
        return v[k];
    }

    float targetMs_;
    std::vector<FrameRecord> records_;
    uint32_t cursor_ = 0, filled_ = 0;
    FrameRecord cur_;
    std::atomic<float> quality_{1.0f};
    std::atomic<uint32_t> hitches_{0};
    mutable std::mutex dumpMutex_;
};

struct PhaseScope {
    FrameGovernor& g;
    FrameGovernor::Phase p;
    double t0;
    PhaseScope(FrameGovernor& gov, FrameGovernor::Phase ph) : g(gov), p(ph), t0(nowMs()) {}
    ~PhaseScope() { g.add(p, static_cast<float>(nowMs() - t0)); }
};

// ======== 任务池 ========
class JobPool {
public:
    using Fn = void (*)(void*);
    enum Priority : uint8_t { High = 0, Normal = 1, Low = 2, PriorityCount = 3 };

    struct Job {
        Fn fn = nullptr;
        void* arg = nullptr;
        std::atomic<int32_t> deps{1};
        Job* nextCont = nullptr;
        Job* contHead = nullptr;
        uint8_t prio = Normal;
    };

    explicit JobPool(uint32_t workers, uint32_t maxJobs = 1u << 16) {
        slab_.reset(new Job[maxJobs]);
        free_.reserve(maxJobs);
        for (uint32_t i = 0; i < maxJobs; ++i) free_.push_back(&slab_[i]);
        if (workers == 0) {
            const uint32_t hw = std::thread::hardware_concurrency();
            workers = hw > 1 ? hw - 1 : 1;
        }
        threads_.reserve(workers);
        for (uint32_t i = 0; i < workers; ++i) threads_.emplace_back([this] { loop(); });
    }

    ~JobPool() {
        waitIdle();
        stop_.store(true, std::memory_order_release);
        cv_.notify_all();
        for (auto& t : threads_) if (t.joinable()) t.join();
    }

    uint32_t workerCount() const { return static_cast<uint32_t>(threads_.size()); }
    uint64_t completed() const { return completed_.load(std::memory_order_relaxed); }
    uint64_t overflowRuns() const { return overflow_.load(std::memory_order_relaxed); }

    Job* alloc(Fn fn, void* arg, Priority p = Normal) {
        Job* j = nullptr;
        {
            std::lock_guard<std::mutex> lk(freeMutex_);
            if (!free_.empty()) { j = free_.back(); free_.pop_back(); }
        }
        if (!j) return nullptr;
        j->fn = fn; j->arg = arg; j->prio = p;
        j->deps.store(1, std::memory_order_relaxed);
        j->nextCont = j->contHead = nullptr;
        return j;
    }

    // 要赶在 submit(parent) 之前挂好
    void then(Job* parent, Job* child) {
        FPS_ASSERT(child->deps.load() >= 1);
        child->deps.fetch_add(1, std::memory_order_relaxed);
        child->nextCont = parent->contHead;
        parent->contHead = child;
    }

    void submit(Job* root) {
        if (root->deps.fetch_sub(1, std::memory_order_acq_rel) == 1) enqueue(root);
    }
    void submitHigh(Job* root) { root->prio = High; submit(root); }

    // 调用线程自己下场干一个活，没活可干返回 false
    FPS_NODISCARD bool helpOne() { return tryRunOne(); }

    void parallelFor(uint32_t count, uint32_t grain,
                     void (*fn)(void*, uint32_t, uint32_t), void* ctx) {
        if (count == 0) return;
        grain = std::max(1u, grain);
        if (count <= grain) { fn(ctx, 0, count); return; }

        struct Task { void (*fn)(void*, uint32_t, uint32_t); void* ctx; uint32_t b, e;
                      std::atomic<uint32_t>* left; };
        std::vector<Task> tasks;
        tasks.reserve((count + grain - 1) / grain);
        std::atomic<uint32_t> left{0};
        for (uint32_t i = 0; i < count; i += grain) {
            tasks.push_back({fn, ctx, i, std::min(count, i + grain), &left});
            left.fetch_add(1, std::memory_order_relaxed);
        }
        for (auto& t : tasks) {
            Job* j = alloc([](void* p) {
                auto* t = static_cast<Task*>(p);
                t->fn(t->ctx, t->b, t->e);
                t->left->fetch_sub(1, std::memory_order_acq_rel);
            }, &t, Normal);
            if (j) submit(j);
            else { fn(ctx, t.b, t.e); left.fetch_sub(1, std::memory_order_acq_rel); overflow_.fetch_add(1); }
        }
        while (left.load(std::memory_order_acquire) != 0) {
            if (!helpOne()) std::this_thread::yield();
        }
    }

    void waitIdle() {
        while (outstanding_.load(std::memory_order_acquire) != 0) {
            if (!helpOne()) std::this_thread::yield();
        }
    }

private:
    void enqueue(Job* j) {
        outstanding_.fetch_add(1, std::memory_order_relaxed);
        if (!lanes_[j->prio].push(j) && !lanes_[Normal].push(j)) {
            overflow_.fetch_add(1, std::memory_order_relaxed);
            j->fn(j->arg);
            complete(j);
            return;
        }
        cv_.notify_one();
    }

    void complete(Job* j) {
        for (Job* c = j->contHead; c; c = c->nextCont) {
            if (c->deps.fetch_sub(1, std::memory_order_acq_rel) == 1) enqueue(c);
        }
        completed_.fetch_add(1, std::memory_order_relaxed);
        {
            std::lock_guard<std::mutex> lk(freeMutex_);
            free_.push_back(j);
        }
        outstanding_.fetch_sub(1, std::memory_order_acq_rel);
    }

    bool tryRunOne() {
        Job* j = nullptr;
        for (uint8_t p = 0; p < PriorityCount; ++p) {
            if (lanes_[p].pop(j)) { j->fn(j->arg); complete(j); return true; }
        }
        return false;
    }

    void loop() {
        for (;;) {
            if (tryRunOne()) continue;
            if (stop_.load(std::memory_order_acquire)) {
                bool any = false;
                for (uint8_t p = 0; p < PriorityCount && !any; ++p) any = !lanes_[p].empty();
                if (!any) return;
                continue;
            }
            std::unique_lock<std::mutex> lk(waitMutex_);
            cv_.wait_for(lk, std::chrono::microseconds(200), [this] {
                for (uint8_t p = 0; p < PriorityCount; ++p) if (!lanes_[p].empty()) return true;
                return stop_.load(std::memory_order_acquire);
            });
        }
    }

    std::vector<std::thread> threads_;
    std::unique_ptr<Job[]> slab_;
    std::vector<Job*> free_;
    std::mutex freeMutex_;
    MpmcRing<Job*, 8192> lanes_[PriorityCount];
    std::atomic<uint32_t> outstanding_{0};
    std::atomic<uint64_t> completed_{0};
    std::atomic<uint64_t> overflow_{0};
    std::atomic<bool> stop_{false};
    std::mutex waitMutex_;
    std::condition_variable cv_;
};

using Job = JobPool::Job;

// ======== 内存 ========
// 双缓冲 arena。flip 的时候如果上一帧快顶满了，就顺手把马上要复用的那个槽扩大，
// 这会儿没人引用它，扩了也没事
class FrameArena {
public:
    explicit FrameArena(size_t bytesPerSlot, size_t maxBytes = 256u << 20)
        : maxBytes_(maxBytes) {
        buf_[0].resize(bytesPerSlot);
        buf_[1].resize(bytesPerSlot);
    }
    std::span<uint8_t> alloc(size_t n, size_t align = 16) {
        auto& b = buf_[idx_];
        const size_t base = (cursor_ + align - 1) & ~(align - 1);
        if (base + n > b.size()) {
            // 帧中间千万别扩容，一重分配，这帧发出去的 span 就全悬空了 Σ(っ °Д °;)っ
            // 这里只记一下要多少，下次 flip() 再按峰值扩（不超过 maxBytes_）
            peak_ = std::max(peak_, base + n);
            ++overflow_;
            return {};
        }
        cursor_ = base + n;
        peak_ = std::max(peak_, cursor_);
        return {b.data() + base, n};
    }
    void flip() {
        idx_ ^= 1u;
        cursor_ = 0;
        auto& slot = buf_[idx_];
        const size_t want = peak_ + peak_ / 2 + 4096;
        if (want > slot.size() && slot.size() < maxBytes_)
            slot.resize(std::min(maxBytes_, want));
        peak_ = 0;
    }
    size_t used() const { return cursor_; }
    size_t capacity() const { return buf_[0].size(); }
    uint64_t overflows() const { return overflow_; }
    void setMaxBytes(size_t b) { maxBytes_ = std::max<size_t>(b, 4096); }
private:
    std::vector<uint8_t> buf_[2];
    size_t cursor_ = 0, peak_ = 0, maxBytes_;
    uint32_t idx_ = 0;
    uint64_t overflow_ = 0;
};

class DeferredQueue {
public:
    explicit DeferredQueue(uint32_t frames = 3) : delay_(frames) {}
    void push(std::function<void()> fn) { entries_.push_back({frame_ + delay_, std::move(fn)}); }
    void tick() {
        ++frame_;
        size_t keep = 0;
        for (size_t i = 0; i < entries_.size(); ++i) {
            if (entries_[i].frame <= frame_) entries_[i].fn();
            else entries_[keep++] = std::move(entries_[i]);
        }
        entries_.resize(keep);
    }
    size_t pending() const { return entries_.size(); }
private:
    struct Entry { uint64_t frame; std::function<void()> fn; };
    std::vector<Entry> entries_;
    uint64_t frame_ = 0;
    uint32_t delay_;
};

class UploadRing {
public:
    UploadRing(size_t sliceBytes, uint32_t frames) : sliceBytes_(sliceBytes) {
        mapped_.assign(std::max(1u, frames), nullptr);
    }
    void bind(std::span<void* const> slices) {
        for (size_t i = 0; i < mapped_.size() && i < slices.size(); ++i) mapped_[i] = slices[i];
    }
    std::span<uint8_t> alloc(uint32_t bytes, uint32_t align = 256) {
        void* base = mapped_[index_];
        if (!base) return {};
        const size_t cur = (cursor_ + align - 1) & ~static_cast<size_t>(align - 1);
        if (cur + bytes > sliceBytes_) { ++exhausted_; return {}; }
        cursor_ = cur + bytes;
        return {static_cast<uint8_t*>(base) + cur, bytes};
    }
    void nextFrame() { index_ = (index_ + 1) % static_cast<uint32_t>(mapped_.size()); cursor_ = 0; }
    uint32_t frameIndex() const { return index_; }
    size_t sliceBytes() const { return sliceBytes_; }
    uint64_t exhausted() const { return exhausted_; }
private:
    std::vector<void*> mapped_;
    size_t sliceBytes_;
    size_t cursor_ = 0;
    uint32_t index_ = 0;
    uint64_t exhausted_ = 0;
};

// ======== 显存驻留 ========
struct IResidencyBackend {
    virtual ~IResidencyBackend() = default;
    virtual bool makeResident(uint64_t id, uint64_t bytes) = 0;
    virtual void evict(uint64_t id) = 0;
    virtual void destroy(uint64_t id) = 0;
};

// 两代 LRU。淘汰掉的条目还留在表里，touch / pin 能救回来。
// 救之前先腾够地方 (used + bytes <= budget)，不然一帧里扎堆复活会把显存撑爆
class ResidencyHeap {
public:
    enum Kind : uint8_t { Texture = 0, Buffer, Pipeline, KindCount };

    struct Stats {
        uint64_t used[KindCount] = {};
        uint64_t peak[KindCount] = {};
        uint64_t budget[KindCount] = {};
        uint64_t evictions = 0;
        uint64_t revives = 0;
        uint64_t thrash = 0;
        uint64_t rejected = 0;
    };

    explicit ResidencyHeap(DeferredQueue& d) : deferred_(d) { pool_.reserve(1u << 14); }
    ~ResidencyHeap() = default;

    void setBackend(IResidencyBackend* b) { backend_ = b; }
    const Stats& stats() const { return stats_; }
    uint64_t resident(Kind k) const { return stats_.used[k]; }
    uint64_t evictions() const { return stats_.evictions; }
    uint64_t revives() const { return stats_.revives; }
    uint64_t thrash() const { return stats_.thrash; }
    uint64_t rejected() const { return stats_.rejected; }

    bool add(uint64_t id, uint64_t bytes, Kind k) {
        std::lock_guard<std::mutex> lk(mutex_);
        if (map_.count(id)) return false;
        if (stats_.budget[k] && stats_.used[k] + bytes > stats_.budget[k]) {
            evictDownTo(k, stats_.budget[k] > bytes ? stats_.budget[k] - bytes : 0);
        }
        if (backend_ && !backend_->makeResident(id, bytes)) { ++stats_.rejected; return false; }
        Entry* e = obtain();
        e->id = id; e->bytes = bytes; e->kind = k; e->gen = 0; e->resident = true;
        e->pins = 0; e->evictedFrame = 0;
        map_[id] = e;
        linkFront(e);
        stats_.used[k] += bytes;
        stats_.peak[k] = std::max(stats_.peak[k], stats_.used[k]);
        return true;
    }

    void remove(uint64_t id) {
        std::lock_guard<std::mutex> lk(mutex_);
        auto it = map_.find(id);
        if (it == map_.end()) return;
        Entry* e = it->second;
        if (e->resident) { unlink(e); stats_.used[e->kind] -= e->bytes; }
        map_.erase(it);
        recycle(e);
        retire(id);
    }

    // 每帧起码调一次，被淘汰的资源也是在这里复活
    void touch(uint64_t id) {
        std::lock_guard<std::mutex> lk(mutex_);
        auto it = map_.find(id);
        if (it == map_.end()) return;
        Entry* e = it->second;
        if (!e->resident) { revive(e); return; }
        if (e->gen == 0) {
            if (newHead_[e->kind] == e) return;
            unlink(e);
            linkFront(e);
        } else {
            unlink(e);
            e->gen = 0;
            linkFront(e);
        }
    }

    void pin(uint64_t id) {
        std::lock_guard<std::mutex> lk(mutex_);
        auto it = map_.find(id);
        if (it == map_.end()) return;
        Entry* e = it->second;
        if (!e->resident) {
            if (!revive(e)) return;
        }
        ++e->pins;
    }

    void unpin(uint64_t id) {
        std::lock_guard<std::mutex> lk(mutex_);
        auto it = map_.find(id);
        if (it != map_.end() && it->second->pins) --it->second->pins;
    }

    void setBudget(Kind k, uint64_t b) {
        std::lock_guard<std::mutex> lk(mutex_);
        stats_.budget[k] = b;
    }

    void setGlobalBudget(uint64_t bytes) {
        std::lock_guard<std::mutex> lk(mutex_);
        stats_.budget[Texture] = bytes * 6 / 10;
        stats_.budget[Buffer] = bytes * 3 / 10;
        stats_.budget[Pipeline] = bytes / 10;
    }

    void beginFrame() {
        std::lock_guard<std::mutex> lk(mutex_);
        ++frame_;
        // 上一帧碰过的新代整条接到老代链头上，顺序不变。那个 O(n) 只是在改 gen
        for (uint8_t k = 0; k < KindCount; ++k) {
            if (!newHead_[k]) continue;
            for (Entry* e = newHead_[k]; e; e = e->next) e->gen = 1;
            newTail_[k]->next = oldHead_[k];
            if (oldHead_[k]) oldHead_[k]->prev = newTail_[k];
            else oldTail_[k] = newTail_[k];
            oldHead_[k] = newHead_[k];
            newHead_[k] = newTail_[k] = nullptr;
        }
    }

    void endFrame() {
        std::lock_guard<std::mutex> lk(mutex_);
        for (uint8_t k = 0; k < KindCount; ++k)
            if (stats_.budget[k] && stats_.used[k] >= stats_.budget[k])
                evictDownTo(static_cast<Kind>(k), stats_.budget[k] * 85 / 100);
    }

private:
    struct Entry {
        uint64_t id = 0, bytes = 0;
        uint8_t kind = 0, gen = 0;
        bool resident = false;
        uint32_t pins = 0;
        uint64_t evictedFrame = 0;
        Entry* prev = nullptr;
        Entry* next = nullptr;
    };

    // 进来前锁已经拿着了
    bool revive(Entry* e) {
        const uint64_t budget = stats_.budget[e->kind];
        if (budget && stats_.used[e->kind] + e->bytes > budget)
            evictDownTo(static_cast<Kind>(e->kind),
                        budget > e->bytes ? budget - e->bytes : 0);
        if (backend_ && !backend_->makeResident(e->id, e->bytes)) { ++stats_.rejected; return false; }
        e->resident = true;
        e->gen = 0;
        linkFront(e);
        stats_.used[e->kind] += e->bytes;
        stats_.peak[e->kind] = std::max(stats_.peak[e->kind], stats_.used[e->kind]);
        ++stats_.revives;
        if (frame_ - e->evictedFrame <= 2) ++stats_.thrash;
        return true;
    }

    Entry* obtain() {
        if (!free_.empty()) { Entry* e = free_.back(); free_.pop_back(); return e; }
        pool_.push_back(std::make_unique<Entry>());
        return pool_.back().get();
    }
    void recycle(Entry* e) { free_.push_back(e); }

    void linkFront(Entry* e) {
        Entry** head = e->gen == 0 ? &newHead_[e->kind] : &oldHead_[e->kind];
        Entry** tail = e->gen == 0 ? &newTail_[e->kind] : &oldTail_[e->kind];
        e->prev = nullptr;
        e->next = *head;
        if (*head) (*head)->prev = e;
        else *tail = e;
        *head = e;
    }

    void unlink(Entry* e) {
        Entry** head = e->gen == 0 ? &newHead_[e->kind] : &oldHead_[e->kind];
        Entry** tail = e->gen == 0 ? &newTail_[e->kind] : &oldTail_[e->kind];
        if (e->prev) e->prev->next = e->next;
        else if (*head == e) *head = e->next;
        if (e->next) e->next->prev = e->prev;
        else if (*tail == e) *tail = e->prev;
        e->prev = e->next = nullptr;
    }

    void retire(uint64_t id) {
        IResidencyBackend* b = backend_;
        deferred_.push([b, id] { if (b) b->destroy(id); });
    }

    // 先从老代尾巴开始踢，老代踢光了还超，才轮到新代。
    // budget 是硬上限，pinned 的跳过
    void evictDownTo(Kind k, uint64_t target) {
        for (Entry** tail : {&oldTail_[k], &newTail_[k]}) {
            Entry* e = *tail;
            while (e && stats_.used[k] > target) {
                Entry* prev = e->prev;  // unlink 会把 prev 清掉，先记下来
                if (e->pins == 0 && e->resident) {
                    unlink(e);
                    e->resident = false;
                    e->evictedFrame = frame_;
                    stats_.used[k] -= e->bytes;
                    ++stats_.evictions;
                    IResidencyBackend* b = backend_;
                    const uint64_t id = e->id;
                    deferred_.push([b, id] { if (b) b->evict(id); });
                }
                e = prev;
            }
            if (stats_.used[k] <= target) break;
        }
    }

    DeferredQueue& deferred_;
    IResidencyBackend* backend_ = nullptr;
    std::mutex mutex_;
    std::unordered_map<uint64_t, Entry*> map_;
    std::vector<std::unique_ptr<Entry>> pool_;
    std::vector<Entry*> free_;
    Entry* newHead_[KindCount] = {};
    Entry* newTail_[KindCount] = {};
    Entry* oldHead_[KindCount] = {};
    Entry* oldTail_[KindCount] = {};
    Stats stats_;
    uint64_t frame_ = 0;
};

// ======== 流送 ========
struct StreamItem {
    uint64_t id = 0;
    Vec3 center;
    float radius = 1.0f;
    uint32_t bytes = 0;
    uint8_t stage = 0;   // 0 排队 1 解码 2 上传 3 就绪 4 取消
    uint16_t waited = 0; // 已经几帧没抢到预算了
    float score = 0;
    void* user = nullptr;
    std::vector<uint8_t> decoded;
};

struct IDecoder {
    virtual ~IDecoder() = default;
    virtual bool decode(StreamItem& item) = 0;
};

struct IUploadBackend {
    virtual ~IUploadBackend() = default;
    virtual void upload(const uint8_t* src, uint32_t bytes, uint64_t dstKey) = 0;
    virtual void commit() = 0;
};

class Streamer {
public:
    Streamer(JobPool& j, FrameGovernor& g, IDecoder& d, UploadRing& r, IUploadBackend& u)
        : jobs_(j), gov_(g), dec_(d), ring_(r), up_(u) {}
    ~Streamer() { jobs_.waitIdle(); }

    void setBytesPerMs(float b) { bytesPerMs_ = b; }
    void setStarvationFrames(uint16_t f) { starveFrames_ = f; }

    void request(uint64_t assetId, Vec3 center, float radius, uint32_t bytes, void* user) {
        std::lock_guard<std::mutex> lk(mutex_);
        if (items_.count(assetId)) return;
        auto it = std::make_unique<StreamItem>();
        it->id = assetId; it->center = center; it->radius = radius; it->bytes = bytes; it->user = user;
        order_.push_back(it.get());
        items_[assetId] = std::move(it);
    }

    void cancel(uint64_t assetId) {
        std::lock_guard<std::mutex> lk(mutex_);
        auto f = items_.find(assetId);
        if (f != items_.end()) f->second->stage = 4;
    }

    void update(const Frustum& f, const Vec3& camPos) {
        std::vector<StreamItem*> dispatch;
        {
            std::lock_guard<std::mutex> lk(mutex_);
            for (StreamItem* it : order_) {
                if (it->stage >= 3) continue;
                const float dist = std::max((it->center - camPos).length(), 1.0f);
                const bool vis = f.intersects(AABB{it->center - Vec3{it->radius, it->radius, it->radius},
                                                   it->center + Vec3{it->radius, it->radius, it->radius}});
                it->score = it->radius / dist * (vis ? 4.0f : 1.0f);
                // 等太久的直接插队，别把人家饿死了
                if (it->waited >= starveFrames_) it->score += 1e6f;
                else if (it->stage == 0) ++it->waited;
            }
            std::sort(order_.begin(), order_.end(),
                      [](const StreamItem* a, const StreamItem* b) { return a->score > b->score; });

            const double bytesBudget = double(bytesPerMs_) * gov_.budgetMs(FrameGovernor::Stream);
            double used = 0;
            for (StreamItem* it : order_) {
                if (used >= bytesBudget) break;
                if (it->stage != 0) continue;
                it->stage = 1;
                it->waited = 0;
                used += it->bytes;
                dispatch.push_back(it);
            }
        }
        for (StreamItem* it : dispatch) {
            auto* task = new DecodeTask{this, it};
            Job* j = jobs_.alloc([](void* p) {
                auto* t = static_cast<DecodeTask*>(p);
                const bool ok = t->self->dec_.decode(*t->item);
                {
                    std::lock_guard<std::mutex> lk(t->self->mutex_);
                    t->item->stage = ok ? 2 : 4;
                    if (ok) t->self->uploadQueue_.push_back(t->item);
                }
                delete t;
            }, task, JobPool::Normal);
            if (j) jobs_.submit(j);
            else { delete task; it->stage = 0; }
        }
    }

    void flushUploads() {
        std::vector<StreamItem*> batch;
        {
            std::lock_guard<std::mutex> lk(mutex_);
            batch.swap(uploadQueue_);
        }
        const double t0 = nowMs();
        const float msBudget = gov_.budgetMs(FrameGovernor::Stream);
        bool committed = false;
        size_t i = 0;
        for (; i < batch.size(); ++i) {
            StreamItem* it = batch[i];
            if (nowMs() - t0 > msBudget) break;
            auto dst = ring_.alloc(static_cast<uint32_t>(it->decoded.size()));
            if (dst.empty()) break;
            std::memcpy(dst.data(), it->decoded.data(), dst.size());
            up_.upload(dst.data(), static_cast<uint32_t>(dst.size()), it->id);
            committed = true;
            {
                std::lock_guard<std::mutex> lk(mutex_);
                it->stage = 3;
                readyQueue_.push_back(it);
            }
            std::vector<uint8_t>().swap(it->decoded);
        }
        if (i < batch.size()) {
            std::lock_guard<std::mutex> lk(mutex_);
            for (size_t k = i; k < batch.size(); ++k) uploadQueue_.push_back(batch[k]);
        }
        if (committed) up_.commit();
    }

    bool popReady(StreamItem*& out) {
        std::lock_guard<std::mutex> lk(mutex_);
        if (readyQueue_.empty()) return false;
        out = readyQueue_.back();
        readyQueue_.pop_back();
        return true;
    }

    uint32_t queued() const {
        std::lock_guard<std::mutex> lk(mutex_);
        uint32_t n = 0;
        for (auto& kv : items_) if (kv.second->stage < 3) ++n;
        return n;
    }
    uint32_t ready() const {
        std::lock_guard<std::mutex> lk(mutex_);
        return static_cast<uint32_t>(readyQueue_.size());
    }
    uint32_t starved() const {
        std::lock_guard<std::mutex> lk(mutex_);
        uint32_t n = 0;
        for (auto& kv : items_) if (kv.second->waited >= starveFrames_) ++n;
        return n;
    }

    void clear() {
        jobs_.waitIdle();
        std::lock_guard<std::mutex> lk(mutex_);
        items_.clear();
        order_.clear();
        uploadQueue_.clear();
        readyQueue_.clear();
    }

private:
    struct DecodeTask { Streamer* self; StreamItem* item; };
    mutable std::mutex mutex_;
    std::unordered_map<uint64_t, std::unique_ptr<StreamItem>> items_;
    std::vector<StreamItem*> order_, uploadQueue_, readyQueue_;
    JobPool& jobs_;
    FrameGovernor& gov_;
    IDecoder& dec_;
    UploadRing& ring_;
    IUploadBackend& up_;
    float bytesPerMs_ = 512.0f * 1024.0f;
    uint16_t starveFrames_ = 90;
};

// ======== 组批 ========
struct MeshDesc {
    uint32_t meshId = 0;
    AABB bounds;
    uint32_t lodCount = 1;
    float lodScreenError[4] = {0.02f, 0.01f, 0.005f, 0.0f};
};

struct SceneItem {
    uint32_t meshIndex = 0;
    uint32_t material = 0;
    uint32_t pipeline = 0;
    Mat4 world;
};

struct DrawCommand {
    uint64_t sortKey = 0;
    uint32_t meshId = 0, lod = 0, firstInstance = 0, instanceCount = 0;
};

struct InstanceData {
    float world[16];
    uint32_t material = 0;
    uint32_t pad[3] = {};
};

class BatchBuilder {
public:
    struct Stats {
        uint32_t submitted = 0, culled = 0, commands = 0, instances = 0;
        float buildMs = 0;
    };

    struct Ctx;

    void setLodBias(float b) { lodBias_ = std::max(0.1f, b); }

    void begin(const Mat4& vp, const Vec3& cam, float quality) {
        frustum_ = Frustum::fromViewProj(vp);
        cam_ = cam;
        quality_ = quality;
        cmds_.clear();
        inst_.clear();
        stats_ = {};
    }

    void build(JobPool& jobs, std::span<const SceneItem> scene, std::span<const MeshDesc> meshes);

    std::span<const DrawCommand> commands() const { return cmds_; }
    std::span<const InstanceData> instances() const { return inst_; }
    const Stats& stats() const { return stats_; }

private:
    struct Pending {
        uint64_t key = 0;
        uint32_t meshId = 0, lod = 0;
        InstanceData inst;
    };
    struct KeyIndex { uint64_t key = 0; uint32_t idx = 0, pad = 0; };

    static void cullSlice(Ctx* c);

    void sortPairs(JobPool& jobs, std::vector<KeyIndex>& v) {
        if (v.size() < 2) return;
        const uint32_t n = static_cast<uint32_t>(v.size());
        const uint32_t workers = std::max(1u, jobs.workerCount());
        const uint32_t block = std::max(1024u, n / workers);

        auto cmp = [](const KeyIndex& a, const KeyIndex& b) {
            return a.key < b.key || (a.key == b.key && a.idx < b.idx);
        };

        for (uint32_t b = 0; b < n; b += block)
            std::sort(v.begin() + b, v.begin() + std::min(n, b + block), cmp);

        struct Merge { KeyIndex* a; KeyIndex* m; KeyIndex* b; std::atomic<uint32_t>* left; };
        std::vector<Merge> merges;
        for (uint32_t w = block; w < n; w *= 2) {
            merges.clear();
            for (uint32_t b = 0; b < n; b += 2 * w) {
                const uint32_t mid = std::min(n, b + w);
                const uint32_t e = std::min(n, b + 2 * w);
                if (mid < e) merges.push_back({v.data() + b, v.data() + mid, v.data() + e, nullptr});
            }
            if (merges.empty()) break;
            std::atomic<uint32_t> left{static_cast<uint32_t>(merges.size())};
            for (auto& m : merges) m.left = &left;
            for (auto& m : merges) {
                Job* j = jobs.alloc([](void* p) {
                    auto* m = static_cast<Merge*>(p);
                    std::inplace_merge(m->a, m->m, m->b, [](const KeyIndex& x, const KeyIndex& y) {
                        return x.key < y.key || (x.key == y.key && x.idx < y.idx);
                    });
                    m->left->fetch_sub(1, std::memory_order_acq_rel);
                }, &m, JobPool::High);
                if (j) jobs.submit(j);
                else {
                    std::inplace_merge(m.a, m.m, m.b, cmp);
                    left.fetch_sub(1, std::memory_order_acq_rel);
                }
            }
            while (left.load(std::memory_order_acquire)) {
                if (!jobs.helpOne()) std::this_thread::yield();
            }
        }
    }

    std::vector<Pending> pending_;
    std::vector<KeyIndex> keys_;
    std::vector<uint8_t> lodHyst_;
    std::vector<DrawCommand> cmds_;
    std::vector<InstanceData> inst_;
    Frustum frustum_;
    Vec3 cam_;
    float quality_ = 1.0f;
    float lodBias_ = 1.0f;
    Stats stats_;
};

struct BatchBuilder::Ctx {
    const SceneItem* scene;
    const MeshDesc* meshes;
    Pending* out;
    uint8_t* hyst;
    uint32_t b, e;
    Frustum fr;
    Vec3 cam;
    float q, bias;
    uint32_t count;
    std::atomic<uint32_t>* culled;
};

inline void BatchBuilder::build(JobPool& jobs, std::span<const SceneItem> scene, std::span<const MeshDesc> meshes) {
    if (scene.empty()) return;
    const double t0 = nowMs();
    stats_.submitted = static_cast<uint32_t>(scene.size());

    if (lodHyst_.size() != scene.size()) lodHyst_.assign(scene.size(), 0xFF);
    pending_.resize(scene.size());

    const uint32_t workers = std::max(1u, jobs.workerCount());
    const uint32_t per = (static_cast<uint32_t>(scene.size()) + workers - 1) / workers;

    std::vector<Ctx> ctxs;
    ctxs.reserve(workers);
    std::atomic<uint32_t> culled{0};
    for (uint32_t w = 0; w < workers; ++w) {
        const uint32_t b = w * per;
        const uint32_t e = std::min<uint32_t>(static_cast<uint32_t>(scene.size()), b + per);
        if (b >= e) continue;
        ctxs.push_back({scene.data(), meshes.data(), pending_.data() + b, lodHyst_.data() + b,
                        b, e, frustum_, cam_, quality_, lodBias_, 0, &culled});
    }

    for (auto& c : ctxs) {
        Job* j = jobs.alloc([](void* p) { cullSlice(static_cast<Ctx*>(p)); }, &c, JobPool::Normal);
        if (j) jobs.submit(j); else cullSlice(&c);
    }
    jobs.waitIdle();
    stats_.culled = culled.load(std::memory_order_relaxed);

    uint32_t total = 0;
    for (auto& c : ctxs) {
        if (total != c.b) std::memmove(pending_.data() + total, c.out, c.count * sizeof(Pending));
        c.b = total;
        total += c.count;
    }
    if (total == 0) { stats_.buildMs = float(nowMs() - t0); return; }
    pending_.resize(total);

    keys_.resize(total);
    std::pair<KeyIndex*, Pending*> keyFill{keys_.data(), pending_.data()};
    jobs.parallelFor(total, 4096, [](void* p, uint32_t b, uint32_t e) {
        auto* kv = static_cast<std::pair<KeyIndex*, Pending*>*>(p);
        for (uint32_t i = b; i < e; ++i) { kv->first[i].key = kv->second[i].key; kv->first[i].idx = i; }
    }, &keyFill);

    sortPairs(jobs, keys_);

    inst_.resize(total);
    std::tuple<InstanceData*, Pending*, KeyIndex*> perm{
        inst_.data(), pending_.data(), keys_.data()};
    jobs.parallelFor(total, 4096, [](void* p, uint32_t b, uint32_t e) {
        auto* t = static_cast<std::tuple<InstanceData*, Pending*, KeyIndex*>*>(p);
        auto* dst = std::get<0>(*t);
        auto* src = std::get<1>(*t);
        auto* idx = std::get<2>(*t);
        for (uint32_t i = b; i < e; ++i) dst[i] = src[idx[i].idx].inst;
    }, &perm);

    cmds_.reserve(total / 4 + 1);
    for (uint32_t i = 0; i < total;) {
        const Pending& f = pending_[keys_[i].idx];
        uint32_t j = i + 1;
        while (j < total) {
            const Pending& g = pending_[keys_[j].idx];
            if (g.key != f.key || g.meshId != f.meshId || g.lod != f.lod) break;
            ++j;
        }
        cmds_.push_back({f.key, f.meshId, f.lod, i, j - i});
        i = j;
    }
    stats_.commands = static_cast<uint32_t>(cmds_.size());
    stats_.instances = total;
    stats_.buildMs = float(nowMs() - t0);
}

inline void BatchBuilder::cullSlice(Ctx* c) {
    uint32_t n = 0;
    for (uint32_t i = c->b; i < c->e; ++i) {
        const SceneItem& it = c->scene[i];
        const MeshDesc& m = c->meshes[it.meshIndex];
        if (!c->fr.intersects(m.bounds)) { c->culled->fetch_add(1, std::memory_order_relaxed); continue; }

        const float dist = (m.bounds.center() - c->cam).length();
        const float proj = m.bounds.radius() / std::max(dist, 0.001f);
        const float bias = c->bias / std::max(c->q, 0.05f);
        uint32_t lod = 0;
        while (lod + 1 < m.lodCount && proj < m.lodScreenError[lod] * bias) ++lod;

        // 带点滞回，只差一档就先不换，省得在边界上来回跳
        uint8_t* h = &c->hyst[i - c->b];
        if (*h != 0xFF && m.lodCount > 1) {
            const uint32_t prev = *h;
            const uint32_t hi = std::min(prev, 3u);
            if (lod > prev && proj > m.lodScreenError[hi] * bias * 1.15f) lod = prev;
            else if (lod < prev && proj < m.lodScreenError[hi] * bias * 0.85f) lod = prev;
        }
        *h = static_cast<uint8_t>(std::min(lod, 3u));

        Pending& d = c->out[n++];
        d.key = (uint64_t(it.pipeline) << 48) | (uint64_t(it.material) << 32) |
                uint32_t(std::clamp(dist * 64.0f, 0.0f, 4.29e9f));
        d.meshId = m.meshId;
        d.lod = lod;
        std::memcpy(d.inst.world, it.world.m, sizeof(d.inst.world));
        d.inst.material = it.material;
    }
    c->count = n;
}

// ======== 异步 PSO ========
class AsyncPipelineCompiler {
public:
    enum State : uint8_t { Ready = 0, Compiling, Fallback, Failed };
    struct Result { State state = Compiling; void* handle = nullptr; };

    AsyncPipelineCompiler(JobPool& j, uint32_t maxStartsPerFrame = 2)
        : jobs_(j), maxStarts_(maxStartsPerFrame) {}
    ~AsyncPipelineCompiler() { waitAll(); }

    void setCompileFn(std::function<void*(uint64_t)> fn) { compile_ = std::move(fn); }
    void setStallThreshold(uint32_t frames) { stallFrames_ = frames; }
    void setFallback(uint64_t key, void* h) {
        std::lock_guard<std::mutex> lk(mutex_);
        fallbacks_[key] = h;
    }

    // 绝不阻塞，没编好就先给 fallback
    Result acquire(uint64_t key) {
        std::lock_guard<std::mutex> lk(mutex_);
        auto it = slots_.find(key);
        if (it == slots_.end()) {
            auto s = std::make_unique<Slot>();
            s->startedFrame = frame_;
            slots_[key] = std::move(s);
            enqueueStart(key);
            return withFallback(Fallback, key);
        }
        Slot* s = it->second.get();
        const uint8_t st = s->state.load(std::memory_order_acquire);
        if (st == Ready) return {Ready, s->handle.load(std::memory_order_acquire)};
        if (st == Failed) return {Failed, nullptr};

        if (++s->misses >= stallFrames_ && frame_ - s->startedFrame > stallFrames_ && !s->queued) {
            s->misses.store(0);
            s->startedFrame = frame_;
            stalls_.fetch_add(1, std::memory_order_relaxed);
            enqueueStart(key);
        }
        return withFallback(Compiling, key);
    }

    void preload(std::span<const uint64_t> keys) {
        std::lock_guard<std::mutex> lk(mutex_);
        for (uint64_t k : keys) {
            if (slots_.count(k)) continue;
            auto s = std::make_unique<Slot>();
            s->startedFrame = frame_;
            slots_[k] = std::move(s);
            enqueueStart(k);
        }
    }

    void beginFrame() { ++frame_; }

    void endFrame() {
        std::vector<uint64_t> todo;
        {
            std::lock_guard<std::mutex> lk(mutex_);
            todo.swap(startQueue_);
            for (uint64_t k : todo) {
                auto it = slots_.find(k);
                if (it != slots_.end()) it->second->queued = false;
            }
        }
        uint32_t started = 0;
        for (uint64_t k : todo) {
            if (started >= maxStarts_) {
                std::lock_guard<std::mutex> lk(mutex_);
                enqueueStart(k);
                continue;
            }
            start(k, JobPool::Low);
            ++started;
        }
    }

    bool drain(Result& out, uint64_t& key) {
        std::lock_guard<std::mutex> lk(mutex_);
        if (readyQueue_.empty()) return false;
        key = readyQueue_.back();
        readyQueue_.pop_back();
        auto it = slots_.find(key);
        if (it == slots_.end()) return false;
        out = {Ready, it->second->handle.load(std::memory_order_acquire)};
        return true;
    }

    size_t pending() const {
        std::lock_guard<std::mutex> lk(mutex_);
        return slots_.size();
    }
    uint64_t compiles() const { return compiles_.load(std::memory_order_relaxed); }
    uint64_t stalls() const { return stalls_.load(std::memory_order_relaxed); }

    void waitAll() {
        while (inflight_.load(std::memory_order_acquire)) std::this_thread::yield();
    }

private:
    struct Slot {
        std::atomic<uint8_t> state{Compiling};
        std::atomic<void*> handle{nullptr};
        std::atomic<uint32_t> misses{0};
        uint32_t startedFrame = 0;
        bool queued = false;
    };

    Result withFallback(State s, uint64_t key) {
        auto f = fallbacks_.find(key);
        return {s, f != fallbacks_.end() ? f->second : nullptr};
    }

    void enqueueStart(uint64_t key) {   // 进来前锁已经拿着了
        auto it = slots_.find(key);
        if (it == slots_.end() || it->second->queued) return;
        it->second->queued = true;
        startQueue_.push_back(key);
    }

    void start(uint64_t key, JobPool::Priority p) {
        inflight_.fetch_add(1, std::memory_order_relaxed);
        compiles_.fetch_add(1, std::memory_order_relaxed);
        auto* pair = new std::pair<AsyncPipelineCompiler*, uint64_t>(this, key);
        Job* j = jobs_.alloc([](void* raw) {
            auto* pr = static_cast<std::pair<AsyncPipelineCompiler*, uint64_t>*>(raw);
            AsyncPipelineCompiler* self = pr->first;
            const uint64_t k = pr->second;
            void* h = self->compile_ ? self->compile_(k) : nullptr;
            {
                std::lock_guard<std::mutex> lk(self->mutex_);
                auto it = self->slots_.find(k);
                if (it != self->slots_.end()) {
                    it->second->handle.store(h, std::memory_order_release);
                    it->second->state.store(h ? Ready : Failed, std::memory_order_release);
                    if (h) self->readyQueue_.push_back(k);
                }
            }
            self->inflight_.fetch_sub(1, std::memory_order_acq_rel);
            delete pr;
        }, pair, p);
        if (j) { jobs_.submit(j); return; }
        delete pair;
        void* h = compile_ ? compile_(key) : nullptr;
        std::lock_guard<std::mutex> lk(mutex_);
        auto it = slots_.find(key);
        if (it != slots_.end()) {
            it->second->handle.store(h);
            it->second->state.store(h ? Ready : Failed);
            if (h) readyQueue_.push_back(key);
        }
        inflight_.fetch_sub(1, std::memory_order_acq_rel);
    }

    JobPool& jobs_;
    std::function<void*(uint64_t)> compile_;
    mutable std::mutex mutex_;
    std::unordered_map<uint64_t, std::unique_ptr<Slot>> slots_;
    std::unordered_map<uint64_t, void*> fallbacks_;
    std::vector<uint64_t> readyQueue_, startQueue_;
    std::atomic<uint32_t> inflight_{0};
    std::atomic<uint64_t> compiles_{0};
    std::atomic<uint64_t> stalls_{0};
    uint32_t maxStarts_;
    uint32_t stallFrames_ = 3;
    uint32_t frame_ = 0;
};

// ======== 门面 ========
struct Config {
    float targetFps = 60.0f;
    uint32_t workerThreads = 0;
    uint32_t maxJobs = 1u << 16;
    float bytesPerMs = 512.0f * 1024.0f;
    size_t arenaBytes = 8u << 20;
    size_t arenaMaxBytes = 256u << 20;
    size_t uploadSliceBytes = 4u << 20;
    uint32_t framesInFlight = 3;
    uint64_t vramBudget = 2ull << 30;
    uint32_t compilesPerFrame = 2;
    uint16_t streamStarveFrames = 90;
    float lodBias = 1.0f;
    bool enableProfiler = false;
};

struct EngineStats {
    float p95Ms = 0, medianMs = 0, quality = 1;
    uint64_t hitches = 0, evictions = 0, revives = 0, thrash = 0, rejected = 0;
    uint64_t compiles = 0, stalls = 0, vramUsed = 0;
    uint64_t ringExhausted = 0, arenaOverflow = 0, jobOverflow = 0;
    uint32_t streamQueued = 0, streamReady = 0, streamStarved = 0;
    uint32_t drawn = 0, culled = 0;
    float buildMs = 0;
};

class Engine {
public:
    Engine() = default;
    ~Engine() { shutdown(); }

    bool init(const Config& cfg, IDecoder* dec, IUploadBackend* up,
              IResidencyBackend* res = nullptr) {
        if (!dec || !up || running_) return false;
        cfg_ = cfg;
        if (cfg_.framesInFlight == 0) cfg_.framesInFlight = 1;
        if (cfg_.workerThreads == 0) {
            const uint32_t hw = std::thread::hardware_concurrency();
            cfg_.workerThreads = hw > 1 ? hw - 1 : 1;
        }
        gov_ = std::make_unique<FrameGovernor>(cfg_.targetFps);
        jobs_ = std::make_unique<JobPool>(cfg_.workerThreads, cfg_.maxJobs);
        ring_ = std::make_unique<UploadRing>(cfg_.uploadSliceBytes, cfg_.framesInFlight);
        arena_ = std::make_unique<FrameArena>(cfg_.arenaBytes, cfg_.arenaMaxBytes);
        res_ = std::make_unique<ResidencyHeap>(deferred_);
        res_->setBackend(res);
        res_->setGlobalBudget(cfg_.vramBudget);
        stream_ = std::make_unique<Streamer>(*jobs_, *gov_, *dec, *ring_, *up);
        stream_->setBytesPerMs(cfg_.bytesPerMs);
        stream_->setStarvationFrames(cfg_.streamStarveFrames);
        pso_ = std::make_unique<AsyncPipelineCompiler>(*jobs_, cfg_.compilesPerFrame);
        batch_.setLodBias(cfg_.lodBias);
        if (cfg_.enableProfiler) prof::start("framepace");
        running_ = true;
        return true;
    }

    void shutdown() {
        if (!running_) return;
        running_ = false;
        stream_->clear();
        jobs_->waitIdle();
        deferred_.tick();
        pso_.reset();
        stream_.reset();
        res_.reset();
        jobs_.reset();
        ring_.reset();
        arena_.reset();
        gov_.reset();
        prof::stop();
    }

    void beginFrame() {
        FPS_PROFILE_FRAME();
        gov_->beginFrame();
        res_->beginFrame();
        pso_->beginFrame();
        arena_->flip();
    }

    void endFrame() {
        FPS_PROFILE_SCOPE("endFrame");
        res_->endFrame();
        pso_->endFrame();
        FPS_PROFILE_PLOT("vram_used", double(res_->resident(ResidencyHeap::Texture)));
        FPS_PROFILE_PLOT("quality", double(gov_->qualityScale()));
        FPS_PROFILE_PLOT("stream_queued", double(stream_->queued()));
        deferred_.tick();
        ring_->nextFrame();
        gov_->endFrame();
    }

    EngineStats stats() const {
        EngineStats s;
        if (!gov_) return s;
        s.p95Ms = gov_->p95Ms();
        s.medianMs = gov_->medianMs();
        s.quality = gov_->qualityScale();
        s.hitches = gov_->hitchCount();
        s.evictions = res_->evictions();
        s.revives = res_->revives();
        s.thrash = res_->thrash();
        s.rejected = res_->rejected();
        s.vramUsed = res_->resident(ResidencyHeap::Texture);
        s.compiles = pso_->compiles();
        s.stalls = pso_->stalls();
        s.streamQueued = stream_->queued();
        s.streamReady = stream_->ready();
        s.streamStarved = stream_->starved();
        s.drawn = batch_.stats().commands;
        s.culled = batch_.stats().culled;
        s.buildMs = batch_.stats().buildMs;
        s.ringExhausted = ring_->exhausted();
        s.arenaOverflow = arena_->overflows();
        s.jobOverflow = jobs_->overflowRuns();
        return s;
    }

    std::string dumpReport() const {
        const EngineStats s = stats();
        char buf[1024];
        std::snprintf(buf, sizeof(buf),
            "{\"p95_ms\":%.3f,\"median_ms\":%.3f,\"quality\":%.3f,\"hitches\":%llu,"
            "\"evictions\":%llu,\"revives\":%llu,\"thrash\":%llu,\"rejected\":%llu,"
            "\"vram_used\":%llu,\"compiles\":%llu,\"stalls\":%llu,\"stream_queued\":%u,"
            "\"stream_ready\":%u,\"stream_starved\":%u,\"drawn\":%u,\"culled\":%u,"
            "\"build_ms\":%.3f,\"ring_exhausted\":%llu,\"arena_overflow\":%llu,"
            "\"job_overflow\":%llu}",
            s.p95Ms, s.medianMs, s.quality, (unsigned long long)s.hitches,
            (unsigned long long)s.evictions, (unsigned long long)s.revives,
            (unsigned long long)s.thrash, (unsigned long long)s.rejected,
            (unsigned long long)s.vramUsed, (unsigned long long)s.compiles,
            (unsigned long long)s.stalls, s.streamQueued, s.streamReady, s.streamStarved,
            s.drawn, s.culled, s.buildMs, (unsigned long long)s.ringExhausted,
            (unsigned long long)s.arenaOverflow, (unsigned long long)s.jobOverflow);
        return std::string(buf);
    }

    FrameGovernor& governor() { return *gov_; }
    JobPool& jobs() { return *jobs_; }
    Streamer& streamer() { return *stream_; }
    BatchBuilder& batch() { return batch_; }
    UploadRing& uploads() { return *ring_; }
    DeferredQueue& deferred() { return deferred_; }
    FrameArena& arena() { return *arena_; }
    ResidencyHeap& residency() { return *res_; }
    AsyncPipelineCompiler& pipelines() { return *pso_; }
    const Config& config() const { return cfg_; }
    bool running() const { return running_; }

private:
    Config cfg_;
    std::unique_ptr<FrameGovernor> gov_;
    std::unique_ptr<JobPool> jobs_;
    std::unique_ptr<UploadRing> ring_;
    std::unique_ptr<FrameArena> arena_;
    std::unique_ptr<ResidencyHeap> res_;
    std::unique_ptr<Streamer> stream_;
    std::unique_ptr<AsyncPipelineCompiler> pso_;
    DeferredQueue deferred_;
    BatchBuilder batch_;
    bool running_ = false;
};

// ======== 自检 ========
inline bool selfTest() {
    int fail = 0;
    auto check = [&](bool ok, const char* what) {
        if (!ok) { std::fprintf(stderr, "[fps] selftest FAIL: %s\n", what); ++fail; }
    };

    {
        MpmcRing<uint32_t, 1024> r;
        uint32_t v = 0;
        for (uint32_t i = 0; i < 900; ++i) check(r.push(i), "ring push");
        for (uint32_t i = 0; i < 900; ++i) check(r.pop(v) && v == i, "ring fifo");
        check(!r.pop(v), "ring empty");
    }

    {
        JobPool pool(4, 4096);
        std::atomic<uint32_t> n{0};
        Job* root = pool.alloc([](void*) {}, nullptr);
        for (int i = 0; i < 8; ++i) {
            Job* c = pool.alloc([](void* p) { static_cast<std::atomic<uint32_t>*>(p)->fetch_add(1); },
                                &n, JobPool::Normal);
            pool.then(root, c);
            pool.submit(c);
        }
        pool.submit(root);
        pool.waitIdle();
        check(n.load() == 8, "dag joins");
        std::atomic<uint64_t> sum{0};
        pool.parallelFor(10000, 128, [](void* p, uint32_t b, uint32_t e) {
            auto* s = static_cast<std::atomic<uint64_t>*>(p);
            for (uint32_t i = b; i < e; ++i) s->fetch_add(i, std::memory_order_relaxed);
        }, &sum);
        check(sum.load() == 49995000ull, "parallelFor sum");
    }

    {
        FrameArena a(1024, 1u << 20);
        check(a.alloc(1000).size() == 1000, "arena fits");
        a.flip();
        check(a.alloc(4000).size() == 4000, "arena grows on flip");
        check(a.alloc(1u << 19).empty(), "arena respects max");
    }

    {
        DeferredQueue dq(2);
        ResidencyHeap h(dq);
        struct B : IResidencyBackend {
            uint64_t ev = 0, de = 0;
            bool makeResident(uint64_t, uint64_t) override { return true; }
            void evict(uint64_t) override { ++ev; }
            void destroy(uint64_t) override { ++de; }
        } b;
        h.setBackend(&b);
        h.setBudget(ResidencyHeap::Texture, 4u << 20);
        for (uint64_t i = 0; i < 10; ++i) h.add(i, 1u << 20, ResidencyHeap::Texture);
        check(h.resident(ResidencyHeap::Texture) <= (4u << 20), "add trims to budget");
        h.beginFrame();
        h.endFrame();
        check(h.resident(ResidencyHeap::Texture) <= (4u << 20) * 85 / 100, "lru trims to waterline");
        check(h.evictions() > 0, "lru evicted");
        h.beginFrame();
        for (uint64_t i = 0; i < 10; ++i) h.touch(i);
        check(h.resident(ResidencyHeap::Texture) <= (4u << 20), "revive storm stays in budget");
        check(h.revives() > 0, "touch revived evicted entry");
        h.beginFrame();
        h.endFrame();
        dq.tick(); dq.tick(); dq.tick();
        check(b.ev > 0, "deferred evictions ran");
    }

    {
        JobPool pool(4, 1 << 15);
        BatchBuilder bb;
        std::vector<MeshDesc> meshes(4);
        for (auto& m : meshes) { m.meshId = 1; m.bounds = {{-1,-1,-1},{1,1,1}}; m.lodCount = 1; }
        std::vector<SceneItem> scene(20000);
        for (uint32_t i = 0; i < scene.size(); ++i) { scene[i].meshIndex = i % 4; scene[i].material = i % 8; }

        bb.begin(Mat4{}, {0,0,0}, 1.0f);
        bb.build(pool, scene, meshes);
        const std::vector<DrawCommand> first(bb.commands().begin(), bb.commands().end());
        bb.begin(Mat4{}, {0,0,0}, 1.0f);
        bb.build(pool, scene, meshes);
        const std::vector<DrawCommand> second(bb.commands().begin(), bb.commands().end());
        check(first.size() == second.size(), "build deterministic size");
        check(std::equal(first.begin(), first.end(), second.begin(),
                         [](const DrawCommand& a, const DrawCommand& b) {
                             return a.sortKey == b.sortKey && a.meshId == b.meshId &&
                                    a.firstInstance == b.firstInstance;
                         }), "build deterministic order");
        uint32_t covered = 0;
        for (const auto& c : bb.commands()) covered += c.instanceCount;
        check(covered == bb.instances().size(), "commands cover all instances");
    }

    {
        JobPool pool(2, 1024);
        AsyncPipelineCompiler pc(pool);
        std::atomic<uint32_t> ran{0};
        pc.setCompileFn([&](uint64_t k) { ran.fetch_add(1); return reinterpret_cast<void*>(k + 1); });
        const auto r1 = pc.acquire(7);
        check(r1.state == AsyncPipelineCompiler::Fallback, "miss returns fallback not block");
        pc.beginFrame();
        pc.endFrame();
        pc.waitAll();
        const auto r2 = pc.acquire(7);
        check(r2.state == AsyncPipelineCompiler::Ready && r2.handle == reinterpret_cast<void*>(8),
              "compiled handle delivered");
        check(ran.load() == 1, "compiled exactly once");
    }

    if (fail == 0) std::fprintf(stderr, "[fps] selftest OK\n");
    return fail == 0;
}

}  // namespace fps

#ifdef FPS_SINGLE_MAIN
int main() { return fps::selfTest() ? 0 : 1; }
#endif