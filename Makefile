.PHONY: all build build-ts build-go test check clean

all: build

build: build-ts build-go

build-ts:
	pnpm build

build-go:
	mkdir -p bin
	go build -o bin/studio ./cmd/studio

test:
	pnpm typecheck
	pnpm test
	go test ./...

check: test build

clean:
	rm -rf dist bin packages/*/dist
