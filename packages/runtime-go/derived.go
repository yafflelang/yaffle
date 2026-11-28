package yaffle

import (
	"bytes"
	"cmp"
	"math"
	"math/big"
	"reflect"
)

// Derived arrays: map/filter/indicesWhere/isSorted/flatten/findIndex/contains/slice/concat,
// used in write formulas and checks, and value equality of composite values (docs/IR.md §6).

// Filter returns the elements for which keep holds, in order.
func Filter[T any](s []T, keep func(T) bool) []T {
	out := make([]T, 0, len(s))
	for _, e := range s {
		if keep(e) {
			out = append(out, e)
		}
	}
	return out
}

// IndicesWhere returns the indices of the elements for which f holds.
func IndicesWhere[T any](s []T, f func(T) bool) []int64 {
	out := []int64{}
	for i, e := range s {
		if f(e) {
			out = append(out, int64(i))
		}
	}
	return out
}

// IsSorted reports whether key(s[i]) <= key(s[i+1]) for all consecutive elements.
func IsSorted[T any, K cmp.Ordered](s []T, key func(T) K) bool {
	if len(s) < 2 {
		return true
	}
	prev := key(s[0])
	for i := 1; i < len(s); i++ {
		cur := key(s[i])
		if cmp.Compare(prev, cur) > 0 {
			return false
		}
		prev = cur
	}
	return true
}

// IsSortedBytes reports whether key(s[i]) <= key(s[i+1]) lexicographically.
func IsSortedBytes[T any](s []T, key func(T) []byte) bool {
	if len(s) < 2 {
		return true
	}
	prev := key(s[0])
	for i := 1; i < len(s); i++ {
		cur := key(s[i])
		if bytes.Compare(prev, cur) > 0 {
			return false
		}
		prev = cur
	}
	return true
}

// IsSortedBig reports whether key(s[i]) <= key(s[i+1]) for big integer keys.
func IsSortedBig[T any](s []T, key func(T) *big.Int) bool {
	if len(s) < 2 {
		return true
	}
	prev := key(s[0])
	for i := 1; i < len(s); i++ {
		cur := key(s[i])
		if prev.Cmp(cur) > 0 {
			return false
		}
		prev = cur
	}
	return true
}

// Flatten flattens a slice of slices by one level.
func Flatten[T any](s [][]T) []T {
	n := 0
	for _, sub := range s {
		n += len(sub)
	}
	out := make([]T, 0, n)
	for _, sub := range s {
		out = append(out, sub...)
	}
	return out
}

// FlattenBytes concatenates byte slices into a single byte slice.
func FlattenBytes(s [][]byte) []byte {
	n := 0
	for _, sub := range s {
		n += len(sub)
	}
	out := make([]byte, 0, n)
	for _, sub := range s {
		out = append(out, sub...)
	}
	return out
}

// FindIndex returns the index of the first element satisfying pred, or -1 if none does.
func FindIndex[T any](s []T, pred func(T) bool) int64 {
	for i, e := range s {
		if pred(e) {
			return int64(i)
		}
	}
	return -1
}

// Contains reports whether any element of s equals v using value equality.
func Contains[T any](s []T, v any) bool {
	for _, e := range s {
		if Equal(e, v) {
			return true
		}
	}
	return false
}

// SliceArr returns s[start:end] (or s[start:] when !hasEnd), checking bounds (RANGE).
func SliceArr[T any](s []T, start int, hasEnd bool, end int) []T {
	e := len(s)
	if hasEnd {
		e = end
	}
	if start < 0 || start > e || e > len(s) {
		Fail(RANGE, "slice [%d, %d) out of bounds for length %d", start, e, len(s))
	}
	return s[start:e:e]
}

// SliceBytes returns b[start:end] (or b[start:] when !hasEnd), checking bounds (RANGE).
func SliceBytes(b []byte, start int, hasEnd bool, end int) []byte {
	e := len(b)
	if hasEnd {
		e = end
	}
	if start < 0 || start > e || e > len(b) {
		Fail(RANGE, "slice [%d, %d) out of bounds for %d bytes", start, e, len(b))
	}
	return b[start:e:e]
}

// ZeroRanges returns a copy of b with each [start, end) byte range zeroed.
func ZeroRanges(b []byte, ranges [][2]int) []byte {
	out := append([]byte{}, b...)
	for _, r := range ranges {
		lo := max(0, r[0])
		hi := min(len(out), r[1])
		clear(out[lo:hi])
	}
	return out
}

// Concat joins arrays in order.
func Concat[T any](parts ...[]T) []T {
	n := 0
	for _, p := range parts {
		n += len(p)
	}
	out := make([]T, 0, n)
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

// Equal is value equality (docs/IR.md §6): numbers by mathematical value (whatever their Go
// types), strings, bytes and arrays element-wise, structs by their output (exported) fields, so
// two values are equal exactly when their canonical JSON is. Floats compare like their JSON:
// NaN equals NaN, and -0 differs from 0.
func Equal(a, b any) bool {
	if ab, ok := a.([]byte); ok {
		if bb, ok := b.([]byte); ok {
			return bytes.Equal(ab, bb)
		}
	}
	return equalV(reflect.ValueOf(a), reflect.ValueOf(b), map[[2]uintptr]bool{})
}

func isIntKind(k reflect.Kind) bool {
	return k >= reflect.Int && k <= reflect.Int64
}

func isUintKind(k reflect.Kind) bool {
	return k >= reflect.Uint && k <= reflect.Uintptr
}

var bigIntType = reflect.TypeOf((*big.Int)(nil))

func bigOf(v reflect.Value) (*big.Int, bool) {
	switch {
	case isIntKind(v.Kind()):
		return big.NewInt(v.Int()), true
	case isUintKind(v.Kind()):
		return new(big.Int).SetUint64(v.Uint()), true
	case v.Type() == bigIntType && !v.IsNil():
		return v.Interface().(*big.Int), true
	}
	return nil, false
}

func equalV(a, b reflect.Value, seen map[[2]uintptr]bool) bool {
	if !a.IsValid() || !b.IsValid() {
		return a.IsValid() == b.IsValid()
	}
	for a.Kind() == reflect.Interface && !a.IsNil() {
		a = a.Elem()
	}
	for b.Kind() == reflect.Interface && !b.IsNil() {
		b = b.Elem()
	}
	if x, ok := bigOf(a); ok {
		if y, ok := bigOf(b); ok {
			return x.Cmp(y) == 0
		}
		if b.Kind() == reflect.Float32 || b.Kind() == reflect.Float64 {
			f, acc := new(big.Float).SetInt(x).Float64()
			return acc == big.Exact && f == b.Float()
		}
		return false
	}
	switch a.Kind() {
	case reflect.Float32, reflect.Float64:
		var y float64
		switch {
		case b.Kind() == reflect.Float32 || b.Kind() == reflect.Float64:
			y = b.Float()
		default:
			if z, ok := bigOf(b); ok {
				f, acc := new(big.Float).SetInt(z).Float64()
				return acc == big.Exact && f == a.Float()
			}
			return false
		}
		x := a.Float()
		if math.IsNaN(x) || math.IsNaN(y) {
			return math.IsNaN(x) && math.IsNaN(y)
		}
		return x == y && math.Signbit(x) == math.Signbit(y)
	case reflect.Bool:
		return b.Kind() == reflect.Bool && a.Bool() == b.Bool()
	case reflect.String:
		return b.Kind() == reflect.String && a.String() == b.String()
	case reflect.Slice, reflect.Array:
		if b.Kind() != reflect.Slice && b.Kind() != reflect.Array {
			return false
		}
		if a.Len() != b.Len() {
			return false
		}
		for i := 0; i < a.Len(); i++ {
			if !equalV(a.Index(i), b.Index(i), seen) {
				return false
			}
		}
		return true
	case reflect.Pointer:
		if b.Kind() != reflect.Pointer {
			return false
		}
		if a.IsNil() || b.IsNil() {
			return a.IsNil() && b.IsNil()
		}
		if a.Pointer() == b.Pointer() {
			return true
		}
		k := [2]uintptr{a.Pointer(), b.Pointer()}
		if seen[k] {
			return true
		}
		seen[k] = true
		return equalV(a.Elem(), b.Elem(), seen)
	case reflect.Struct:
		if a.Type() != b.Type() {
			return false
		}
		for i := 0; i < a.NumField(); i++ {
			if !a.Type().Field(i).IsExported() {
				continue
			}
			if !equalV(a.Field(i), b.Field(i), seen) {
				return false
			}
		}
		return true
	case reflect.Interface:
		return b.Kind() == reflect.Interface && a.IsNil() && b.IsNil()
	}
	return reflect.DeepEqual(a.Interface(), b.Interface())
}
