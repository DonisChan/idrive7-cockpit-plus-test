CXX ?= g++
CXXFLAGS ?= -std=c++14 -O2 -Wall -Wextra -pthread
TARGET_CXXFLAGS ?= $(CXXFLAGS) -g0 -ffunction-sections -fdata-sections -fvisibility=hidden
LD_UNIT ?= -Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2 -Wl,--gc-sections -Wl,--as-needed

.PHONY: all test clean

all: cockpit-cid-vision

cockpit-cid-vision: main.cpp vision_core.cpp vision_core.h cover_decode.cpp cover_decode.h stb_image.h
	$(CXX) $(TARGET_CXXFLAGS) $(LD_UNIT) -o $@ main.cpp vision_core.cpp cover_decode.cpp
	strip $@

test_vision_core: test_vision_core.cpp vision_core.cpp vision_core.h
	$(CXX) $(CXXFLAGS) -o $@ test_vision_core.cpp vision_core.cpp

test_cover_decode: test_cover_decode.cpp cover_decode.cpp cover_decode.h stb_image.h
	$(CXX) $(CXXFLAGS) -o $@ test_cover_decode.cpp cover_decode.cpp

test: test_vision_core test_cover_decode
	./test_vision_core
	./test_cover_decode

clean:
	rm -f cockpit-cid-vision test_vision_core test_cover_decode
