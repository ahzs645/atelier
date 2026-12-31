;; SPDX-License-Identifier: Apache-2.0
;; Sixteen rows at a time. Each lane sums a single output, in input order.
;; y starts with the biases plus the optional residual. All addresses are bytes.
(module
  (memory (export "memory") 8 8)
  (func (export "dense") (param $weights i32) (param $x i32) (param $y i32)
                        (param $columns i32) (param $rows i32)
    (local $p i32) (local $left i32) (local $input v128)
    (local $a v128) (local $b v128) (local $c v128) (local $d v128)
    (loop $block
      (local.set $p (local.get $x))
      (local.set $left (local.get $columns))
      (local.set $a (v128.load (local.get $y)))
      (local.set $b (v128.load offset=16 (local.get $y)))
      (local.set $c (v128.load offset=32 (local.get $y)))
      (local.set $d (v128.load offset=48 (local.get $y)))
      (loop $column
        (local.set $input (v128.load32_splat (local.get $p)))
        (local.set $a (f32x4.add (local.get $a) (f32x4.mul (v128.load (local.get $weights)) (local.get $input))))
        (local.set $b (f32x4.add (local.get $b) (f32x4.mul (v128.load offset=16 (local.get $weights)) (local.get $input))))
        (local.set $c (f32x4.add (local.get $c) (f32x4.mul (v128.load offset=32 (local.get $weights)) (local.get $input))))
        (local.set $d (f32x4.add (local.get $d) (f32x4.mul (v128.load offset=48 (local.get $weights)) (local.get $input))))
        (local.set $p (i32.add (local.get $p) (i32.const 4)))
        (local.set $weights (i32.add (local.get $weights) (i32.const 64)))
        (br_if $column (local.tee $left (i32.sub (local.get $left) (i32.const 1)))))
      (v128.store (local.get $y) (local.get $a))
      (v128.store offset=16 (local.get $y) (local.get $b))
      (v128.store offset=32 (local.get $y) (local.get $c))
      (v128.store offset=48 (local.get $y) (local.get $d))
      (local.set $y (i32.add (local.get $y) (i32.const 64)))
      (br_if $block (local.tee $rows (i32.sub (local.get $rows) (i32.const 16))))))
)
