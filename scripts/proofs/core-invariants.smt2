; Mathematical models, not a translation of JavaScript or Rust.
; Source correspondence and numeric restrictions are documented in docs/optimization-2026-12-06.md.
(set-option :timeout 10000)

; Scaled scroll coordinates are finite, count and overscan are nonnegative integers.
(declare-const offset Real)
(declare-const viewportEnd Real)
(declare-const first Int)
(declare-const last Int)
(declare-const count Int)
(declare-const overscan Int)
(define-fun minI ((a Int) (b Int)) Int (ite (< a b) a b))
(define-fun maxI ((a Int) (b Int)) Int (ite (> a b) a b))
(push)
(assert (and (>= offset 0) (>= viewportEnd offset) (>= count 0) (>= overscan 0)))
(assert (and (<= first offset) (< offset (+ first 1))))
(assert (and (< (- last 1) viewportEnd) (<= viewportEnd last)))
(define-fun start () Int (minI count (maxI 0 (- first overscan))))
(define-fun end () Int (minI count (+ last overscan)))
(assert (not (and (<= 0 start) (<= start end) (<= end count))))
(check-sat)
(pop)

; Every step in one queue cycle selects an in-range index.
(declare-const n Int)
(declare-const cursor Int)
(declare-const step Int)
(push)
(assert (and (> n 0) (<= (- 1) cursor) (< cursor n) (<= 1 step) (<= step n)))
(define-fun index () Int (mod (+ cursor step) n))
(assert (not (and (<= 0 index) (< index n))))
(check-sat)
(pop)

; Distinct offsets in one cycle never revisit an index, so a full cycle covers every index.
(declare-const other Int)
(push)
(assert (and (> n 0) (<= (- 1) cursor) (< cursor n)
  (<= 1 step) (<= step n) (<= 1 other) (<= other n) (distinct step other)))
(assert (= (mod (+ cursor step) n) (mod (+ cursor other) n)))
(check-sat)
(pop)

; Abstract recovery stages are ranked 0..5. Quality and trigger are equivalence classes.
(declare-const stage Int)
(declare-const missingUrl Bool)
(declare-const canRetryWithoutCors Bool)
(declare-const lowestQuality Bool)
(push)
(assert (and (<= 0 stage) (<= stage 5)))
(define-fun nextStage () Int
  (ite (and (< stage 1) (not missingUrl) canRetryWithoutCors) 1
  (ite (and (< stage 2) (not missingUrl)) 2
  (ite (and (< stage 3) (not lowestQuality)) 3
  (ite (< stage 4) 4 5)))))
(assert (not (and (<= nextStage 5)
  (ite (= stage 5) (= nextStage 5) (> nextStage stage)))))
(check-sat)
(pop)
