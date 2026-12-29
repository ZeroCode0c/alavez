//! Where a member's sample sits inside a reference window, and at what time scale.
//!
//! A member sends 30 s of SPFP1 features taken from its own copy of the film, on its own local
//! time grid. The coordinator holds features of the reference copy, on the content time grid.
//! [`correlate`] answers both questions at once: by what factor local time runs against content
//! time (a PAL transfer runs 25/23.976 ≈ 4 % fast), and at which reference frame the sample
//! starts. The caller turns that into `contentTicks = localTicks · scale + offsetTicks`.
//!
//! The method is a normalised cross-correlation over every full-overlap lag, repeated for each
//! candidate scale. Scales within 0.003 of each other produce almost the same peak — a 0.1 %
//! difference is one frame over a 30 s sample — so the winner among such a family of scales
//! is settled by measuring the drift between the two halves of the sample instead. Reliability
//! comes from the peak itself and from how far it stands above its runner-up: periodic audio,
//! silence and unrelated films all produce peaks that no single lag wins clearly.
//!
//! This is a faithful port of Jellyfin's `FeatureCorrelator`; the constants and the order of the
//! arithmetic (`f64` accumulation, `f32` storage) are part of the contract, not incidental.

use crate::FRAME_RATE;

/// Minimum peak normalised cross-correlation for a successful match.
pub const MIN_NCC: f64 = 0.5;

/// Minimum ratio between the best peak and the best peak outside [`EXCLUSION_FRAMES`] of it.
pub const MIN_PEAK_RATIO: f64 = 1.15;

/// Half width, in frames, of the zone around the best peak ignored when looking for the
/// runner-up: half a second.
pub const EXCLUSION_FRAMES: usize = FRAME_RATE / 2;

/// The candidate time scales: content time per local time.
///
/// Unity, then the film-to-PAL and film-to-NTSC transfers in both directions.
pub const CANDIDATE_SCALES: [f64; 7] = [
    1.0,
    25.0 / 23.976,
    23.976 / 25.0,
    24.0 / 23.976,
    23.976 / 24.0,
    25.0 / 24.0,
    24.0 / 25.0,
];

/// Below this, an energy or a variance counts as zero.
const EPSILON: f64 = 1e-9;

/// How far apart two candidate scales may be and still be judged by measured drift rather than
/// by their correlation peaks.
const SCALE_FAMILY_WIDTH: f64 = 0.003;

/// The outcome of [`correlate`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CorrelationMatch {
    /// Whether the match passes the reliability criteria.
    pub success: bool,
    /// The best scale: content time per local time.
    pub scale: f64,
    /// The (fractional) reference frame at which sample frame 0 starts.
    pub start_frame: f64,
    /// The peak normalised cross-correlation.
    pub ncc: f64,
    /// The ratio between the peak and the best peak outside ±0.5 s of it.
    pub peak_ratio: f64,
}

impl CorrelationMatch {
    /// The empty match: nothing was found, and nothing may be read from the other fields.
    pub const NONE: Self = Self {
        success: false,
        scale: 1.0,
        start_frame: 0.0,
        ncc: f64::NEG_INFINITY,
        peak_ratio: 0.0,
    };
}

/// Correlates the sample against the reference for every given scale and keeps the best match.
///
/// `sample` is the member's features on its local time grid, `reference` the features of the
/// reference copy on the content time grid, `scales` the candidates to try (normally
/// [`CANDIDATE_SCALES`]; every scale must be positive). [`CorrelationMatch::success`] tells
/// whether the result is reliable; on a sample or a reference too short to correlate at any
/// scale the result is [`CorrelationMatch::NONE`].
#[must_use]
pub fn correlate(sample: &[f32], reference: &[f32], scales: &[f64]) -> CorrelationMatch {
    let smoothed_reference = smooth(reference);
    let curves: Vec<Vec<f64>> = scales
        .iter()
        .map(|&scale| ncc_curve(&smooth(&resample(sample, scale)), &smoothed_reference))
        .collect();

    let mut best = None;
    let mut best_lag = 0;
    for (s, curve) in curves.iter().enumerate() {
        if curve.is_empty() {
            continue;
        }

        let lag = arg_max(curve);
        if best.is_none_or(|b: usize| curve[lag] > curves[b][best_lag]) {
            best = Some(s);
            best_lag = lag;
        }
    }

    let Some(mut best_index) = best else {
        return CorrelationMatch::NONE;
    };

    // Neighbouring candidates (e.g. 25/24 and 25/23.976) differ by 0.1 %, one frame over a 30 s
    // sample, and the interpolation needed by non-unity scales lowers their peak; pick among them
    // by the drift measured between the two halves of the sample instead.
    let measured = measure_scale(
        sample,
        &smoothed_reference,
        scales[best_index],
        best_lag as f64 - 1.0,
    );
    if let Some(measured_scale) = measured {
        let mut chosen = best_index;
        for (s, curve) in curves.iter().enumerate() {
            if !curve.is_empty()
                && (scales[s] - scales[best_index]).abs() <= SCALE_FAMILY_WIDTH
                && (scales[s] - measured_scale).abs() < (scales[chosen] - measured_scale).abs()
            {
                chosen = s;
            }
        }

        if chosen != best_index {
            let curve = &curves[chosen];
            let from = best_lag.saturating_sub(EXCLUSION_FRAMES);
            let to = (curve.len() - 1).min(best_lag + EXCLUSION_FRAMES);
            let mut lag = from;
            for i in from..=to {
                if curve[i] > curve[lag] {
                    lag = i;
                }
            }

            best_index = chosen;
            best_lag = lag;
        }
    }

    let best_curve = &curves[best_index];
    let ncc = best_curve[best_lag];
    let mut runner_up = f64::NEG_INFINITY;
    for (i, &value) in best_curve.iter().enumerate() {
        if i.abs_diff(best_lag) > EXCLUSION_FRAMES && value > runner_up {
            runner_up = value;
        }
    }

    let ratio = if runner_up <= EPSILON {
        f64::INFINITY
    } else {
        ncc / runner_up
    };
    let success = ncc >= MIN_NCC && ratio >= MIN_PEAK_RATIO;

    // Resampled element i corresponds to sample (content-relative) frame i + 1, see resample.
    CorrelationMatch {
        success,
        scale: scales[best_index],
        start_frame: refine_peak(best_curve, best_lag) - 1.0,
        ncc,
        peak_ratio: ratio,
    }
}

/// Measures the actual scale from the content positions of the two halves of the sample, both
/// resampled by `scale` and searched near the position predicted by `start_frame`.
///
/// `reference` is already smoothed, `start_frame` is the approximate reference frame of sample
/// frame 0. Returns `None` when a half does not match clearly.
fn measure_scale(sample: &[f32], reference: &[f32], scale: f64, start_frame: f64) -> Option<f64> {
    let half = sample.len() / 2;
    let first = locate_precisely(&sample[..half], reference, scale, start_frame);
    let second = locate_precisely(
        &sample[half..],
        reference,
        scale,
        start_frame + (half as f64 * scale),
    );
    match (first, second) {
        (Some(first), Some(second)) => Some((second - first) / half as f64),
        _ => None,
    }
}

/// Finds the content position of one segment within ±20 frames of where `predicted_start` puts
/// it, or `None` when it does not match there.
fn locate_precisely(
    segment: &[f32],
    reference: &[f32],
    scale: f64,
    predicted_start: f64,
) -> Option<f64> {
    const RADIUS: i64 = 20;

    let probe = smooth(&resample(segment, scale));
    let predicted_lag = (predicted_start + 1.0).round_ties_even() as i64;
    let from = (predicted_lag - RADIUS).max(0);
    let to = (predicted_lag + RADIUS + probe.len() as i64).min(reference.len() as i64);
    if to - from < probe.len() as i64 + 2 {
        return None;
    }

    let curve = ncc_curve(&probe, &reference[from as usize..to as usize]);
    // The only departure from the C#: there `ArgMax` returns 0 for an empty curve and the next
    // line indexes it, which throws. An empty curve means the probe was too short to correlate
    // at all, which is exactly "this half does not give a position".
    if curve.is_empty() {
        return None;
    }

    let lag = arg_max(&curve);
    if curve[lag] < MIN_NCC * 0.8 {
        return None;
    }

    Some(from as f64 + refine_peak(&curve, lag) - 1.0)
}

/// Resamples delta features in time by `scale`: the deltas are integrated back to energies, the
/// energies are linearly interpolated at local positions `k / scale` and differentiated again.
///
/// Element `i` of the result is the delta between content-relative frames `i` and `i + 1`.
fn resample(features: &[f32], scale: f64) -> Vec<f32> {
    if features.len() < 2 {
        return Vec::new();
    }

    let mut energies = Vec::with_capacity(features.len());
    let mut running = 0.0;
    energies.push(running);
    for &v in &features[1..] {
        running += f64::from(v);
        energies.push(running);
    }

    let count = ((features.len() - 1) as f64 * scale + 1e-9).floor() as usize + 1;
    let mut result = Vec::with_capacity(count - 1);
    let mut previous = energies[0];
    let last = features.len() - 1;
    for k in 1..count {
        let x = k as f64 / scale;
        let i0 = (x.floor() as usize).min(last);
        let i1 = (i0 + 1).min(last);
        let frac = x - i0 as f64;
        let value = energies[i0] + ((energies[i1] - energies[i0]) * frac);
        result.push((value - previous) as f32);
        previous = value;
    }

    result
}

/// Computes the Pearson normalised cross-correlation of `probe` against every full-overlap
/// position of `reference`.
///
/// One coefficient per lag; empty when the probe has fewer than two elements or is longer than
/// the reference.
fn ncc_curve(probe: &[f32], reference: &[f32]) -> Vec<f64> {
    let n = probe.len();
    if n < 2 || reference.len() < n {
        return Vec::new();
    }

    let mut mean = 0.0;
    for &v in probe {
        mean += f64::from(v);
    }

    mean /= n as f64;
    let mut centered = vec![0.0f32; n];
    let mut probe_energy = 0.0;
    for (slot, &v) in centered.iter_mut().zip(probe) {
        let c = f64::from(v) - mean;
        *slot = c as f32;
        probe_energy += c * c;
    }

    let lags = reference.len() - n + 1;
    let mut curve = vec![0.0; lags];
    if probe_energy < EPSILON {
        return curve;
    }

    let probe_norm = probe_energy.sqrt();

    // Prefix sums of the reference and its square for O(1) window statistics.
    let mut sum = vec![0.0; reference.len() + 1];
    let mut sum_sq = vec![0.0; reference.len() + 1];
    for (i, &v) in reference.iter().enumerate() {
        let v = f64::from(v);
        sum[i + 1] = sum[i] + v;
        sum_sq[i + 1] = sum_sq[i] + (v * v);
    }

    for (lag, slot) in curve.iter_mut().enumerate() {
        let s1 = sum[lag + n] - sum[lag];
        let s2 = sum_sq[lag + n] - sum_sq[lag];
        let variance = s2 - (s1 * s1 / n as f64);
        if variance < EPSILON {
            continue;
        }

        // The probe is centered, so the reference mean drops out of the numerator.
        let dot = dot(&centered, &reference[lag..lag + n]);
        *slot = dot / (probe_norm * variance.sqrt());
    }

    curve
}

/// The dot product of two equally long slices, accumulated in eight `f32` lanes and summed at
/// the end — the same arithmetic as the C#, which does this with explicit SIMD.
fn dot(a: &[f32], b: &[f32]) -> f64 {
    let mut lanes_a = a.chunks_exact(8);
    let mut lanes_b = b.chunks_exact(8);
    let mut acc = [0.0f32; 8];
    for (chunk_a, chunk_b) in lanes_a.by_ref().zip(lanes_b.by_ref()) {
        for (slot, (&x, &y)) in acc.iter_mut().zip(chunk_a.iter().zip(chunk_b)) {
            *slot += x * y;
        }
    }

    let mut total = f64::from(acc.iter().sum::<f32>());
    for (&x, &y) in lanes_a.remainder().iter().zip(lanes_b.remainder()) {
        total += f64::from(x * y);
    }

    total
}

/// Applies a [1 2 1] / 4 smoothing kernel, so the low-pass effect of interpolation affects both
/// sides alike. The edges repeat the first and last value.
fn smooth(values: &[f32]) -> Vec<f32> {
    let last = values.len().saturating_sub(1);
    values
        .iter()
        .enumerate()
        .map(|(i, &value)| {
            let left = values[i.saturating_sub(1)];
            let right = values[(i + 1).min(last)];
            (left + (2.0 * value) + right) * 0.25
        })
        .collect()
}

/// The index of the largest value, the first one when several tie. Zero for an empty slice, as
/// in the C#; every caller checks for emptiness first.
fn arg_max(values: &[f64]) -> usize {
    let mut index = 0;
    for (i, &value) in values.iter().enumerate().skip(1) {
        if value > values[index] {
            index = i;
        }
    }

    index
}

/// Fits a parabola through the peak and its two neighbours and returns its vertex, moved by at
/// most half a frame. Peaks at either end of the curve are returned unrefined.
fn refine_peak(curve: &[f64], index: usize) -> f64 {
    if index == 0 || index + 1 >= curve.len() {
        return index as f64;
    }

    let left = curve[index - 1];
    let center = curve[index];
    let right = curve[index + 1];
    let denominator = left - (2.0 * center) + right;
    if denominator.abs() < EPSILON {
        return index as f64;
    }

    let delta = 0.5 * (left - right) / denominator;
    index as f64 + delta.clamp(-0.5, 0.5)
}

#[cfg(test)]
mod tests;
