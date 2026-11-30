package state

import "slices"

func upsertBy[T any](items []T, item T, match func(T) bool) []T {
	if idx := slices.IndexFunc(items, match); idx >= 0 {
		items[idx] = item
		return items
	}
	return append(items, item)
}

func upsertByReverse[T any](items []T, item T, match func(T) bool) []T {
	for i := len(items) - 1; i >= 0; i-- {
		if match(items[i]) {
			items[i] = item
			return items
		}
	}
	return append(items, item)
}

func removeBy[T any](items []T, match func(T) bool) []T {
	if idx := slices.IndexFunc(items, match); idx >= 0 {
		return slices.Delete(items, idx, idx+1)
	}
	return items
}
