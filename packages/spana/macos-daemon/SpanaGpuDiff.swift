// SpanaGpuDiff: Zero-copy Apple Silicon Metal compute accelerator for batched RGBA8888
// perceptual YIQ visual diffing (filmstrips and large screenshot regression suites).
// Uses unified memory (`storageModeShared`) so CPU and GPU share the same buffer with zero copy.
//
// Build: swiftc -O -framework Metal -framework Foundation SpanaGpuDiff.swift -o spana-gpu-diff
// Bench: ./spana-gpu-diff bench [--frames 64] [--width 1920] [--height 1080] [--iters 10]
// Batch: ./spana-gpu-diff batch <width> <height> <frames> <threshold> <fileA> <fileB>

import Foundation
import Metal

private let metalShaderSource = """
#include <metal_stdlib>
using namespace metal;

struct DiffParams {
    uint pixelsPerFrame;
    uint frameCount;
    float maxDelta;
};

static inline float colorDeltaYiq(uchar4 a, uchar4 b) {
    float r1 = float(a.x), g1 = float(a.y), b1 = float(a.z);
    float r2 = float(b.x), g2 = float(b.y), b2 = float(b.z);
    if (a.w < 255) {
        float alpha = float(a.w) * (1.0f / 255.0f);
        r1 = 255.0f + (r1 - 255.0f) * alpha;
        g1 = 255.0f + (g1 - 255.0f) * alpha;
        b1 = 255.0f + (b1 - 255.0f) * alpha;
    }
    if (b.w < 255) {
        float alpha = float(b.w) * (1.0f / 255.0f);
        r2 = 255.0f + (r2 - 255.0f) * alpha;
        g2 = 255.0f + (g2 - 255.0f) * alpha;
        b2 = 255.0f + (b2 - 255.0f) * alpha;
    }
    float dr = r1 - r2;
    float dg = g1 - g2;
    float db = b1 - b2;
    float y = dr * 0.29889531f + dg * 0.58662247f + db * 0.11448223f;
    float i = dr * 0.59597799f - dg * 0.27417610f - db * 0.32180189f;
    float q = dr * 0.21147017f - dg * 0.52261711f + db * 0.31114694f;
    return 0.5053f * y * y + 0.299f * i * i + 0.1957f * q * q;
}

// Each thread processes 4 pixels (16 bytes) for coalesced 128-bit memory reads, then uses
// SIMD-group reduction before a single atomic add per 32-thread simdgroup.
kernel void yiq_diff_batch(
    device const uint4* bufA [[buffer(0)]],
    device const uint4* bufB [[buffer(1)]],
    device atomic_uint* outCounts [[buffer(2)]],
    constant DiffParams& p [[buffer(3)]],
    uint2 gid [[thread_position_in_grid]],
    uint simdLane [[thread_index_in_simdgroup]]
) {
    uint vecIdx = gid.x;
    uint frameIdx = gid.y;
    uint vecsPerFrame = (p.pixelsPerFrame + 3u) >> 2;
    if (frameIdx >= p.frameCount || vecIdx >= vecsPerFrame) return;

    uint baseVec = frameIdx * vecsPerFrame + vecIdx;
    uint4 va = bufA[baseVec];
    uint4 vb = bufB[baseVec];
    uint localCount = 0;

    if (any(va != vb)) {
        uint pixBase = vecIdx << 2;
        uint pixels[4] = { va.x, va.y, va.z, va.w };
        uint pixelsB[4] = { vb.x, vb.y, vb.z, vb.w };
        for (uint k = 0; k < 4; ++k) {
            if (pixBase + k < p.pixelsPerFrame && pixels[k] != pixelsB[k]) {
                uchar4 ca = as_type<uchar4>(pixels[k]);
                uchar4 cb = as_type<uchar4>(pixelsB[k]);
                if (colorDeltaYiq(ca, cb) > p.maxDelta) {
                    localCount += 1;
                }
            }
        }
    }

    uint groupSum = simd_sum(localCount);
    if (simdLane == 0 && groupSum > 0) {
        atomic_fetch_add_explicit(&outCounts[frameIdx], groupSum, memory_order_relaxed);
    }
}
"""

struct DiffParams {
    var pixelsPerFrame: UInt32
    var frameCount: UInt32
    var maxDelta: Float
}

final class MetalBatchDiffer {
    let device: MTLDevice
    let queue: MTLCommandQueue
    let pipeline: MTLComputePipelineState

    init() throws {
        guard let dev = MTLCreateSystemDefaultDevice() else {
            throw NSError(domain: "SpanaGpuDiff", code: 1, userInfo: [NSLocalizedDescriptionKey: "No Metal GPU device available"])
        }
        guard let q = dev.makeCommandQueue() else {
            throw NSError(domain: "SpanaGpuDiff", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to create Metal command queue"])
        }
        let lib = try dev.makeLibrary(source: metalShaderSource, options: nil)
        guard let fn = lib.makeFunction(name: "yiq_diff_batch") else {
            throw NSError(domain: "SpanaGpuDiff", code: 3, userInfo: [NSLocalizedDescriptionKey: "Missing yiq_diff_batch kernel"])
        }
        self.device = dev
        self.queue = q
        self.pipeline = try dev.makeComputePipelineState(function: fn)
    }

    func diffBatch(
        bufA: MTLBuffer,
        bufB: MTLBuffer,
        pixelsPerFrame: Int,
        frameCount: Int,
        threshold: Double
    ) -> [UInt32] {
        let outSize = frameCount * MemoryLayout<UInt32>.stride
        guard let outBuf = device.makeBuffer(length: outSize, options: .storageModeShared),
              let cmd = queue.makeCommandBuffer(),
              let enc = cmd.makeComputeCommandEncoder()
        else {
            return Array(repeating: 0, count: frameCount)
        }
        memset(outBuf.contents(), 0, outSize)

        var params = DiffParams(
            pixelsPerFrame: UInt32(pixelsPerFrame),
            frameCount: UInt32(frameCount),
            maxDelta: Float(35215.0 * threshold * threshold)
        )
        enc.setComputePipelineState(pipeline)
        enc.setBuffer(bufA, offset: 0, index: 0)
        enc.setBuffer(bufB, offset: 0, index: 1)
        enc.setBuffer(outBuf, offset: 0, index: 2)
        enc.setBytes(&params, length: MemoryLayout<DiffParams>.stride, index: 3)

        let vecsPerFrame = (pixelsPerFrame + 3) / 4
        let gridSize = MTLSize(width: vecsPerFrame, height: frameCount, depth: 1)
        let tgW = min(pipeline.maxTotalThreadsPerThreadgroup, 256)
        let tgSize = MTLSize(width: tgW, height: 1, depth: 1)
        enc.dispatchThreads(gridSize, threadsPerThreadgroup: tgSize)
        enc.endEncoding()
        cmd.commit()
        cmd.waitUntilCompleted()

        let ptr = outBuf.contents().bindMemory(to: UInt32.self, capacity: frameCount)
        return Array(UnsafeBufferPointer(start: ptr, count: frameCount))
    }
}

func runBench(frames: Int, width: Int, height: Int, iters: Int, diffPct: Double) throws {
    let tInit0 = CFAbsoluteTimeGetCurrent()
    let differ = try MetalBatchDiffer()
    let initMs = (CFAbsoluteTimeGetCurrent() - tInit0) * 1000.0

    let pixels = width * height
    let frameBytes = pixels * 4
    let totalBytes = frameBytes * frames
    guard let bufA = differ.device.makeBuffer(length: totalBytes, options: .storageModeShared),
          let bufB = differ.device.makeBuffer(length: totalBytes, options: .storageModeShared)
    else {
        fatalError("Failed to allocate unified Metal buffers (\(totalBytes) bytes)")
    }

    let pA = bufA.contents().bindMemory(to: UInt8.self, capacity: totalBytes)
    let pB = bufB.contents().bindMemory(to: UInt8.self, capacity: totalBytes)
    for i in 0..<totalBytes {
        let v = UInt8((i * 31 + 17) & 0xff)
        pA[i] = v
        pB[i] = v
    }
    let changedPixels = Int(Double(pixels) * diffPct)
    for f in 0..<frames {
        let base = f * frameBytes
        for p in 0..<changedPixels {
            let idx = base + p * 4
            pB[idx] = pA[idx] ^ 0xff
            pB[idx + 1] = pA[idx + 1] ^ 0x7f
            pB[idx + 3] = 255
        }
    }

    // Warmup
    let warmCounts = differ.diffBatch(bufA: bufA, bufB: bufB, pixelsPerFrame: pixels, frameCount: frames, threshold: 0.2)

    var times: [Double] = []
    times.reserveCapacity(iters)
    for _ in 0..<iters {
        let t0 = CFAbsoluteTimeGetCurrent()
        _ = differ.diffBatch(bufA: bufA, bufB: bufB, pixelsPerFrame: pixels, frameCount: frames, threshold: 0.2)
        times.append((CFAbsoluteTimeGetCurrent() - t0) * 1000.0)
    }
    times.sort()
    let median = times[times.count / 2]
    let perFrame = median / Double(frames)
    let json = String(
        format: "{\"device\":\"%@\",\"width\":%d,\"height\":%d,\"frames\":%d,\"diffPct\":%.3f,\"initMs\":%.2f,\"medianMs\":%.3f,\"perFrameMs\":%.4f,\"sampleDiffCount\":%u}",
        differ.device.name, width, height, frames, diffPct, initMs, median, perFrame, warmCounts.first ?? 0
    )
    print(json)
}

func diffMappedFiles(
    differ: MetalBatchDiffer,
    width: Int,
    height: Int,
    frames: Int,
    threshold: Double,
    pathA: String,
    pathB: String
) throws -> [UInt32] {
    let dataA = try Data(contentsOf: URL(fileURLWithPath: pathA), options: .mappedIfSafe)
    let dataB = try Data(contentsOf: URL(fileURLWithPath: pathB), options: .mappedIfSafe)
    return dataA.withUnsafeBytes { rawA in
        dataB.withUnsafeBytes { rawB in
            guard let baseA = rawA.baseAddress, let baseB = rawB.baseAddress,
                  let bA = differ.device.makeBuffer(bytes: baseA, length: dataA.count, options: .storageModeShared),
                  let bB = differ.device.makeBuffer(bytes: baseB, length: dataB.count, options: .storageModeShared)
            else {
                return Array(repeating: 0, count: frames)
            }
            return differ.diffBatch(
                bufA: bA,
                bufB: bB,
                pixelsPerFrame: width * height,
                frameCount: frames,
                threshold: threshold
            )
        }
    }
}

func runDaemon() throws {
    let differ = try MetalBatchDiffer()
    // Signal readiness once Metal pipeline is compiled so callers pay shader init only once.
    print("{\"ready\":true,\"device\":\"\(differ.device.name)\"}")
    fflush(stdout)
    while let line = readLine() {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        if trimmed == "quit" { break }
        let parts = trimmed.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 6,
              let width = Int(parts[0]),
              let height = Int(parts[1]),
              let frames = Int(parts[2]),
              let threshold = Double(parts[3])
        else {
            print("{\"error\":\"expected: width\\theight\\tframes\\tthreshold\\tpathA\\tpathB\"}")
            fflush(stdout)
            continue
        }
        do {
            let counts = try diffMappedFiles(
                differ: differ,
                width: width,
                height: height,
                frames: frames,
                threshold: threshold,
                pathA: parts[4],
                pathB: parts[5]
            )
            print("[" + counts.map(String.init).joined(separator: ",") + "]")
        } catch {
            print("{\"error\":\"\(error.localizedDescription)\"}")
        }
        fflush(stdout)
    }
}

func main() throws {
    let args = CommandLine.arguments
    if args.count >= 2 && args[1] == "daemon" {
        try runDaemon()
        return
    }
    if args.count >= 2 && args[1] == "bench" {
        var frames = 64
        var width = 1920
        var height = 1080
        var iters = 15
        var diffPct = 0.01
        var i = 2
        while i + 1 < args.count {
            switch args[i] {
            case "--frames": frames = Int(args[i + 1]) ?? frames
            case "--width": width = Int(args[i + 1]) ?? width
            case "--height": height = Int(args[i + 1]) ?? height
            case "--iters": iters = Int(args[i + 1]) ?? iters
            case "--diff-pct": diffPct = Double(args[i + 1]) ?? diffPct
            default: break
            }
            i += 2
        }
        try runBench(frames: frames, width: width, height: height, iters: iters, diffPct: diffPct)
        return
    }
    if args.count == 8 && args[1] == "batch" {
        let width = Int(args[2]) ?? 0
        let height = Int(args[3]) ?? 0
        let frames = Int(args[4]) ?? 0
        let threshold = Double(args[5]) ?? 0.2
        let differ = try MetalBatchDiffer()
        let counts = try diffMappedFiles(
            differ: differ,
            width: width,
            height: height,
            frames: frames,
            threshold: threshold,
            pathA: args[6],
            pathB: args[7]
        )
        print("[" + counts.map(String.init).joined(separator: ",") + "]")
        return
    }
    fputs("Usage: spana-gpu-diff daemon | bench [--frames N] [--width W] [--height H] [--iters K] [--diff-pct P] | batch <W> <H> <N> <threshold> <fileA> <fileB>\n", stderr)
    exit(1)
}

try main()
