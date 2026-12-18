GO ?= go
UPX ?= upx
BUILD_FLAGS ?= -trimpath
LDFLAGS ?= -s -w
BUILD_DIR := build
AGENT_NAME := kgcfip-agent
HOST_OS := $(shell $(GO) env GOHOSTOS)

ifeq ($(HOST_OS),windows)
	AGENT_BINARY := $(BUILD_DIR)/$(AGENT_NAME).exe
else
	AGENT_BINARY := $(BUILD_DIR)/$(AGENT_NAME)
endif

.PHONY: all build release run test vet clean

all: build

build:
	$(GO) build $(BUILD_FLAGS) -ldflags "$(LDFLAGS)" -o "$(AGENT_BINARY)" .

release: build
	$(UPX) --best "$(AGENT_BINARY)"

run:
	$(GO) run . $(ARGS)

test:
	$(GO) test ./...

vet:
	$(GO) vet ./...

clean:
ifeq ($(HOST_OS),windows)
	@powershell -NoProfile -Command "Remove-Item -LiteralPath '$(AGENT_BINARY)' -Force -ErrorAction SilentlyContinue"
else
	@rm -f "$(BUILD_DIR)/$(AGENT_NAME)"
endif
