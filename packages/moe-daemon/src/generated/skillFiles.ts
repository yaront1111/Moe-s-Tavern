// =============================================================================
// AUTO-GENERATED — DO NOT EDIT MANUALLY
// Source of truth: docs/skills/**
// Regenerate: npm run generate-skill-files (runs automatically on build)
// =============================================================================

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { atomicWriteText } from '../util/atomicWrite.js';

/**
 * Full content of every SKILL.md (and its SOURCE.md, when vendored), keyed by
 * relative path under .moe/skills/. Auto-generated from docs/skills/.
 */
export const SKILL_FILES: Record<string, string> = {
  'adversarial-self-review/SKILL.md': `---
# moe-generated: sha=ae0256117dff
name: adversarial-self-review
description: Use once per task, before moe.complete_step on the final step (or moe.complete_task). Forces you to read your own diff as an attacker, not an author. Catches concurrency bugs, null-deref, embarrassing assumptions and code nothing needs before QA does.
when_to_use: Worker, on the final step of a task, before complete_step or complete_task.
allowed-tools: Read, Grep, Bash(git diff:*), Bash(git log:*)
---

# Adversarial Self-Review

You wrote the code. Now read it like someone who wants to break it.

## The setup

Run \`git diff -- <the paths this task touched>\` — the shared working tree also holds other sessions' edits, so never review a bare \`git diff\`. Read it top to bottom *not* as the author who knows what was intended, but as a hostile reviewer who assumes nothing.

This runs **once per task**, at the end — not after each step. On a mid-epic task, the diff you review is your own task's. On the epic's **final** task, widen it to the whole epic's diff: that's the pass that has to catch what the individual slices couldn't see about each other.

## The checklist (run all of them, every time)

Before \`moe.complete_step\` on the final step or \`moe.complete_task\`, walk every item:

### Concurrency
- What happens if this runs twice concurrently? Same user, same request, same record?
- Is there a check-then-act pattern that needs a lock or a transaction?
- Are you mutating shared state (file, cache, in-memory map) without coordination?
- If a status transition: do you need \`SELECT ... FOR UPDATE\` or an equivalent?

### Inputs
- What if the input is null? Empty string? Empty array? Empty object?
- What if it's negative? Zero? \`Infinity\`? \`NaN\`?
- What if it's enormous (1M items, 1GB string, deeply nested)?
- What if it's malformed (wrong type, missing required fields, extra fields)?
- What if it contains injection-shaped chars (\`'\`, \`;\`, \`--\`, \`<script>\`, \`\${\`)?

### Assumptions
- What assumptions am I making about the caller? (Auth? Trusted source? Validated upstream?)
- What assumptions am I making about the environment? (OS? Filesystem? Network? Time zone?)
- What if the file/record I'm reading was deleted between the check and the use? (TOCTOU)
- What if a dependency I'm calling fails / times out / returns partial data?

### Side effects on every exit path
- Do file handles / sockets / listeners / subprocesses get closed on the *error* path, not just success?
- Are partial writes / partial state changes possible if we throw mid-way?
- If we retry, do we double-charge / double-send / double-write?

### What should not be there
- Is every function, option, parameter and branch you added reached by a caller that exists today? If nothing reaches it, delete it.
- Does the repo, the standard library or an installed dependency already do what a new helper does? Use that and delete the helper.
- Did the change leave dead code or a legacy fallback? Trace indirect callers, registration, stored data and public contracts. Migrate the remaining callers, remove the superseded path and test the surviving behavior.
- Do two tests fail for the same reason? Keep one.
- Is there a change here that no plan step or DoD item asked for? Take it out, and file it with \`moe.create_task\` if it matters.

### Embarrassment test
- If this broke in prod tomorrow and ended up in a postmortem, would I be embarrassed by what I shipped?
- If a senior engineer reviewed this PR cold, what would they ding me for?

## What to do with what you find

The checklist is for finding problems, not for adding a guard per question. For each item that triggers concern:

1. **Real risk** (an input, state or ordering this code can actually receive)? Fix it now, before \`complete_step\`, with the smallest change that closes it, and add the test that fails without the fix.
2. **Theoretical only** (no caller, input or schedule reaches it)? Add no code for it. Say so in the \`complete_step\` \`note\` so QA knows you considered it.
3. **Genuine unknown?** Pause and ask via \`moe.add_comment\` on the task, or \`moe.report_blocked\` if it changes the design.

## What this catches that tests don't

Tests verify behavior you thought to write. Adversarial review catches behavior you didn't think to write. Concurrency races, null-deref on optional fields, hard-coded category strings instead of the enum that was just added, missing cleanup on error paths — these almost never have a failing test before review, because the author didn't write one. They show up in postmortems instead.

## When to skip

Doc-only changes, single-line config tweaks, trivial typo fixes. For anything touching logic, IO, or state — run the full checklist. It takes three minutes and prevents the kind of bug that costs three days.`,
  'cpp/SKILL.md': `---
# moe-generated: sha=6a3a8fd49a5c
name: cpp
description: Use when writing, reviewing, or debugging modern C++ (C++11 and beyond) — .cpp/.cc/.cxx/.h/.hpp files, CMake builds, smart pointers, RAII, move semantics, templates, STL, or concurrency.
domain: programming-languages
version: 1.0.0
tags:
  - cpp
  - c++
  - stl
  - raii
  - templates
  - memory
triggers:
  keywords:
    primary:
      - cpp
      - c++
      - cmake
      - stl
      - template
      - raii
    secondary:
      - smart pointer
      - move
      - constexpr
      - lambda
      - boost
      - qt
  context_boost:
    - systems
    - performance
    - embedded
    - game
    - graphics
  context_penalty:
    - python
    - javascript
    - java
    - web
  priority: high
metadata:
  mcpmarket-version: 1.0.0
---
# C++

## Overview

Modern C++ (C++11 and beyond) patterns including RAII, smart pointers, templates, and STL.

A modern-CMake project template ships with this skill at \`templates/CMakeLists.txt\` (usage in \`templates/README.md\`); start new C++ projects from it.

---

## Modern C++ Fundamentals

### Smart Pointers

\`\`\`cpp
#include <memory>
#include <iostream>

// unique_ptr - exclusive ownership
class Resource {
public:
    Resource() { std::cout << "Resource acquired\\n"; }
    ~Resource() { std::cout << "Resource released\\n"; }
    void use() { std::cout << "Resource used\\n"; }
};

void unique_ptr_example() {
    // Create unique_ptr
    auto ptr = std::make_unique<Resource>();
    ptr->use();

    // Transfer ownership
    auto ptr2 = std::move(ptr);
    // ptr is now nullptr

    // Array support
    auto arr = std::make_unique<int[]>(10);
}

// shared_ptr - shared ownership
void shared_ptr_example() {
    auto shared1 = std::make_shared<Resource>();
    {
        auto shared2 = shared1; // Reference count = 2
        shared2->use();
    } // shared2 destroyed, count = 1

    std::cout << "Use count: " << shared1.use_count() << "\\n";
} // shared1 destroyed, resource released

// weak_ptr - non-owning reference
class Node {
public:
    std::shared_ptr<Node> next;
    std::weak_ptr<Node> prev; // Avoid circular reference

    ~Node() { std::cout << "Node destroyed\\n"; }
};

void weak_ptr_example() {
    auto node1 = std::make_shared<Node>();
    auto node2 = std::make_shared<Node>();

    node1->next = node2;
    node2->prev = node1; // weak_ptr, no ownership

    if (auto locked = node2->prev.lock()) {
        // Use locked (shared_ptr)
    }
}
\`\`\`

### RAII Pattern

\`\`\`cpp
#include <fstream>
#include <mutex>

// File wrapper with RAII
class File {
    std::fstream file_;

public:
    explicit File(const std::string& filename)
        : file_(filename, std::ios::in | std::ios::out) {
        if (!file_.is_open()) {
            throw std::runtime_error("Failed to open file");
        }
    }

    ~File() {
        if (file_.is_open()) {
            file_.close();
        }
    }

    // Delete copy operations
    File(const File&) = delete;
    File& operator=(const File&) = delete;

    // Allow move operations
    File(File&& other) noexcept : file_(std::move(other.file_)) {}
    File& operator=(File&& other) noexcept {
        file_ = std::move(other.file_);
        return *this;
    }

    void write(const std::string& data) {
        file_ << data;
    }
};

// Lock guard (RAII for mutex)
class ThreadSafeCounter {
    mutable std::mutex mutex_;
    int count_ = 0;

public:
    void increment() {
        std::lock_guard<std::mutex> lock(mutex_);
        ++count_;
    }

    int get() const {
        std::lock_guard<std::mutex> lock(mutex_);
        return count_;
    }
};

// Scoped cleanup
template<typename F>
class ScopeGuard {
    F cleanup_;
    bool active_ = true;

public:
    explicit ScopeGuard(F cleanup) : cleanup_(std::move(cleanup)) {}

    ~ScopeGuard() {
        if (active_) cleanup_();
    }

    void dismiss() { active_ = false; }

    ScopeGuard(const ScopeGuard&) = delete;
    ScopeGuard& operator=(const ScopeGuard&) = delete;
};

// Usage
void example() {
    auto resource = acquireResource();
    ScopeGuard guard([&]() { releaseResource(resource); });

    // Do work...

    guard.dismiss(); // Don't cleanup if successful
}
\`\`\`

### Move Semantics

\`\`\`cpp
#include <vector>
#include <string>
#include <utility>

class Buffer {
    std::unique_ptr<char[]> data_;
    size_t size_;

public:
    // Constructor
    explicit Buffer(size_t size) : data_(new char[size]), size_(size) {}

    // Copy constructor
    Buffer(const Buffer& other) : data_(new char[other.size_]), size_(other.size_) {
        std::copy(other.data_.get(), other.data_.get() + size_, data_.get());
    }

    // Move constructor
    Buffer(Buffer&& other) noexcept
        : data_(std::move(other.data_)), size_(other.size_) {
        other.size_ = 0;
    }

    // Copy assignment
    Buffer& operator=(const Buffer& other) {
        if (this != &other) {
            data_.reset(new char[other.size_]);
            size_ = other.size_;
            std::copy(other.data_.get(), other.data_.get() + size_, data_.get());
        }
        return *this;
    }

    // Move assignment
    Buffer& operator=(Buffer&& other) noexcept {
        if (this != &other) {
            data_ = std::move(other.data_);
            size_ = other.size_;
            other.size_ = 0;
        }
        return *this;
    }

    size_t size() const { return size_; }
};

// Perfect forwarding
template<typename T, typename... Args>
std::unique_ptr<T> make_unique_custom(Args&&... args) {
    return std::unique_ptr<T>(new T(std::forward<Args>(args)...));
}
\`\`\`

---

## Templates

### Function Templates

\`\`\`cpp
#include <type_traits>
#include <concepts>

// Basic template
template<typename T>
T max(T a, T b) {
    return (a > b) ? a : b;
}

// Template specialization
template<>
const char* max<const char*>(const char* a, const char* b) {
    return (strcmp(a, b) > 0) ? a : b;
}

// SFINAE (Substitution Failure Is Not An Error)
template<typename T>
typename std::enable_if<std::is_integral<T>::value, T>::type
double_value(T value) {
    return value * 2;
}

// C++20 Concepts
template<typename T>
concept Numeric = std::is_arithmetic_v<T>;

template<Numeric T>
T add(T a, T b) {
    return a + b;
}

// Requires clause
template<typename T>
requires std::is_default_constructible_v<T>
T create_default() {
    return T{};
}

// Variadic templates
template<typename... Args>
void print(Args... args) {
    (std::cout << ... << args) << "\\n";
}

// Fold expressions
template<typename... Args>
auto sum(Args... args) {
    return (args + ...);
}
\`\`\`

### Class Templates

\`\`\`cpp
// Generic container
template<typename T, size_t N>
class Array {
    T data_[N];

public:
    constexpr size_t size() const { return N; }

    T& operator[](size_t index) {
        if (index >= N) throw std::out_of_range("Index out of range");
        return data_[index];
    }

    const T& operator[](size_t index) const {
        if (index >= N) throw std::out_of_range("Index out of range");
        return data_[index];
    }

    T* begin() { return data_; }
    T* end() { return data_ + N; }
    const T* begin() const { return data_; }
    const T* end() const { return data_ + N; }
};

// Template with default arguments
template<typename T, typename Allocator = std::allocator<T>>
class Vector {
    // ...
};

// Partial specialization
template<typename T>
class Container<T*> {
    // Specialization for pointer types
};

// CRTP (Curiously Recurring Template Pattern)
template<typename Derived>
class Counter {
    static inline int count_ = 0;

public:
    Counter() { ++count_; }
    ~Counter() { --count_; }

    static int count() { return count_; }
};

class Widget : public Counter<Widget> {
    // Widget inherits counting behavior
};
\`\`\`

---

## STL Containers and Algorithms

\`\`\`cpp
#include <vector>
#include <map>
#include <unordered_map>
#include <set>
#include <algorithm>
#include <numeric>

void container_examples() {
    // vector
    std::vector<int> vec{1, 2, 3, 4, 5};
    vec.push_back(6);
    vec.emplace_back(7); // Construct in place

    // map
    std::map<std::string, int> ordered_map;
    ordered_map["one"] = 1;
    ordered_map.insert({"two", 2});
    ordered_map.try_emplace("three", 3);

    // unordered_map
    std::unordered_map<std::string, int> hash_map;
    hash_map["one"] = 1;

    // set
    std::set<int> ordered_set{3, 1, 4, 1, 5};
    auto [iter, inserted] = ordered_set.insert(9);
}

void algorithm_examples() {
    std::vector<int> vec{5, 2, 8, 1, 9, 3};

    // Sort
    std::sort(vec.begin(), vec.end());
    std::sort(vec.begin(), vec.end(), std::greater<int>());

    // Find
    auto it = std::find(vec.begin(), vec.end(), 8);
    auto it2 = std::find_if(vec.begin(), vec.end(), [](int n) { return n > 5; });

    // Transform
    std::vector<int> doubled(vec.size());
    std::transform(vec.begin(), vec.end(), doubled.begin(), [](int n) { return n * 2; });

    // Accumulate
    int sum = std::accumulate(vec.begin(), vec.end(), 0);

    // Remove-erase idiom
    vec.erase(std::remove_if(vec.begin(), vec.end(), [](int n) { return n < 3; }), vec.end());

    // C++20 ranges (simplified)
    // auto result = vec | std::views::filter([](int n) { return n > 3; })
    //                   | std::views::transform([](int n) { return n * 2; });
}
\`\`\`

---

## Concurrency

\`\`\`cpp
#include <thread>
#include <future>
#include <mutex>
#include <condition_variable>
#include <atomic>

// Basic threading
void thread_example() {
    std::thread t([]() {
        std::cout << "Hello from thread\\n";
    });
    t.join();
}

// async/future
std::future<int> async_example() {
    return std::async(std::launch::async, []() {
        std::this_thread::sleep_for(std::chrono::seconds(1));
        return 42;
    });
}

// promise/future
void promise_example() {
    std::promise<int> promise;
    std::future<int> future = promise.get_future();

    std::thread producer([&promise]() {
        promise.set_value(42);
    });

    int result = future.get();
    producer.join();
}

// Thread-safe queue
template<typename T>
class ThreadSafeQueue {
    std::queue<T> queue_;
    mutable std::mutex mutex_;
    std::condition_variable cond_;

public:
    void push(T value) {
        std::lock_guard<std::mutex> lock(mutex_);
        queue_.push(std::move(value));
        cond_.notify_one();
    }

    T pop() {
        std::unique_lock<std::mutex> lock(mutex_);
        cond_.wait(lock, [this]() { return !queue_.empty(); });
        T value = std::move(queue_.front());
        queue_.pop();
        return value;
    }

    bool try_pop(T& value) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (queue_.empty()) return false;
        value = std::move(queue_.front());
        queue_.pop();
        return true;
    }
};

// Atomic operations
class AtomicCounter {
    std::atomic<int> count_{0};

public:
    void increment() { count_.fetch_add(1, std::memory_order_relaxed); }
    int get() const { return count_.load(std::memory_order_relaxed); }
};
\`\`\`

---

## Lambda Expressions

\`\`\`cpp
#include <functional>

void lambda_examples() {
    // Basic lambda
    auto add = [](int a, int b) { return a + b; };

    // Capture by value
    int x = 10;
    auto by_value = [x]() { return x; };

    // Capture by reference
    auto by_ref = [&x]() { x++; };

    // Capture all by value
    auto all_value = [=]() { return x; };

    // Capture all by reference
    auto all_ref = [&]() { x++; };

    // Mutable lambda (modify captured values)
    auto mutable_lambda = [x]() mutable { return ++x; };

    // Generic lambda (C++14)
    auto generic = [](auto a, auto b) { return a + b; };

    // Init capture (C++14)
    auto ptr = std::make_unique<int>(42);
    auto capture_move = [p = std::move(ptr)]() { return *p; };

    // Template lambda (C++20)
    auto template_lambda = []<typename T>(std::vector<T>& vec) {
        return vec.size();
    };

    // Constexpr lambda (C++17)
    constexpr auto square = [](int n) constexpr { return n * n; };
    static_assert(square(5) == 25);
}

// Storing lambdas
class EventHandler {
    std::function<void(int)> handler_;

public:
    void set_handler(std::function<void(int)> handler) {
        handler_ = std::move(handler);
    }

    void trigger(int value) {
        if (handler_) handler_(value);
    }
};
\`\`\`

---

## Error Handling

\`\`\`cpp
#include <stdexcept>
#include <optional>
#include <variant>
#include <expected> // C++23

// Custom exception
class DatabaseError : public std::runtime_error {
    int error_code_;

public:
    DatabaseError(const std::string& message, int code)
        : std::runtime_error(message), error_code_(code) {}

    int error_code() const { return error_code_; }
};

// std::optional for nullable values
std::optional<int> find_value(const std::string& key) {
    if (key == "answer") return 42;
    return std::nullopt;
}

void optional_usage() {
    auto result = find_value("answer");

    if (result) {
        std::cout << "Found: " << *result << "\\n";
    }

    int value = result.value_or(0);
}

// std::variant for type-safe union
using Result = std::variant<int, std::string>;

Result compute(bool success) {
    if (success) return 42;
    return std::string("error");
}

void variant_usage() {
    Result r = compute(true);

    std::visit([](auto&& arg) {
        using T = std::decay_t<decltype(arg)>;
        if constexpr (std::is_same_v<T, int>) {
            std::cout << "Success: " << arg << "\\n";
        } else {
            std::cout << "Error: " << arg << "\\n";
        }
    }, r);
}

// std::expected (C++23)
// std::expected<int, std::string> divide(int a, int b) {
//     if (b == 0) return std::unexpected("Division by zero");
//     return a / b;
// }
\`\`\``,
  'cpp/templates/CMakeLists.txt': `# ===========================================
# CMake Project Template
# Usage: Copy to project root
# ===========================================

cmake_minimum_required(VERSION 3.20)
project(MyProject
    VERSION 1.0.0
    DESCRIPTION "Project description"
    LANGUAGES CXX
)

# ===========================================
# C++ Standard and Compiler Settings
# ===========================================

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# Export compile commands for IDE/tools
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

# ===========================================
# Build Options
# ===========================================

option(BUILD_TESTS "Build tests" ON)
option(BUILD_DOCS "Build documentation" OFF)
option(ENABLE_SANITIZERS "Enable sanitizers in Debug" ON)
option(ENABLE_COVERAGE "Enable code coverage" OFF)

# ===========================================
# Compiler Warnings
# ===========================================

add_library(project_warnings INTERFACE)

if(MSVC)
    target_compile_options(project_warnings INTERFACE /W4 /WX)
else()
    target_compile_options(project_warnings INTERFACE
        -Wall
        -Wextra
        -Wpedantic
        -Werror
        -Wshadow
        -Wnon-virtual-dtor
        -Wold-style-cast
        -Wcast-align
        -Wunused
        -Woverloaded-virtual
        -Wconversion
        -Wsign-conversion
        -Wnull-dereference
        -Wdouble-promotion
        -Wformat=2
    )

    # GCC-specific
    if(CMAKE_CXX_COMPILER_ID STREQUAL "GNU")
        target_compile_options(project_warnings INTERFACE
            -Wmisleading-indentation
            -Wduplicated-cond
            -Wduplicated-branches
            -Wlogical-op
        )
    endif()
endif()

# ===========================================
# Sanitizers (Debug only)
# ===========================================

add_library(project_sanitizers INTERFACE)

if(ENABLE_SANITIZERS AND NOT MSVC)
    if(CMAKE_BUILD_TYPE STREQUAL "Debug")
        target_compile_options(project_sanitizers INTERFACE
            -fsanitize=address,undefined
            -fno-omit-frame-pointer
        )
        target_link_options(project_sanitizers INTERFACE
            -fsanitize=address,undefined
        )
    endif()
endif()

# ===========================================
# Dependencies (using FetchContent)
# ===========================================

include(FetchContent)

# fmt library
FetchContent_Declare(
    fmt
    GIT_REPOSITORY https://github.com/fmtlib/fmt.git
    GIT_TAG 10.1.1
)

# spdlog for logging
FetchContent_Declare(
    spdlog
    GIT_REPOSITORY https://github.com/gabime/spdlog.git
    GIT_TAG v1.12.0
)

# CLI11 for command line parsing
FetchContent_Declare(
    cli11
    GIT_REPOSITORY https://github.com/CLIUtils/CLI11.git
    GIT_TAG v2.3.2
)

# nlohmann_json for JSON
FetchContent_Declare(
    json
    GIT_REPOSITORY https://github.com/nlohmann/json.git
    GIT_TAG v3.11.3
)

FetchContent_MakeAvailable(fmt spdlog cli11 json)

# ===========================================
# Main Library
# ===========================================

add_library(\${PROJECT_NAME}_lib
    src/lib/example.cpp
)

target_include_directories(\${PROJECT_NAME}_lib
    PUBLIC
        $<BUILD_INTERFACE:\${CMAKE_CURRENT_SOURCE_DIR}/include>
        $<INSTALL_INTERFACE:include>
    PRIVATE
        \${CMAKE_CURRENT_SOURCE_DIR}/src
)

target_link_libraries(\${PROJECT_NAME}_lib
    PUBLIC
        fmt::fmt
        spdlog::spdlog
        nlohmann_json::nlohmann_json
    PRIVATE
        project_warnings
        project_sanitizers
)

# ===========================================
# Main Executable
# ===========================================

add_executable(\${PROJECT_NAME}
    src/main.cpp
)

target_link_libraries(\${PROJECT_NAME}
    PRIVATE
        \${PROJECT_NAME}_lib
        CLI11::CLI11
        project_warnings
        project_sanitizers
)

# ===========================================
# Testing
# ===========================================

if(BUILD_TESTS)
    enable_testing()

    FetchContent_Declare(
        Catch2
        GIT_REPOSITORY https://github.com/catchorg/Catch2.git
        GIT_TAG v3.5.0
    )
    FetchContent_MakeAvailable(Catch2)

    add_executable(tests
        tests/test_main.cpp
        tests/test_example.cpp
    )

    target_link_libraries(tests
        PRIVATE
            \${PROJECT_NAME}_lib
            Catch2::Catch2WithMain
            project_warnings
    )

    include(CTest)
    include(Catch)
    catch_discover_tests(tests)
endif()

# ===========================================
# Code Coverage
# ===========================================

if(ENABLE_COVERAGE AND CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
    target_compile_options(\${PROJECT_NAME}_lib PRIVATE --coverage -O0 -g)
    target_link_options(\${PROJECT_NAME}_lib PRIVATE --coverage)
endif()

# ===========================================
# Installation
# ===========================================

include(GNUInstallDirs)

install(TARGETS \${PROJECT_NAME}
    RUNTIME DESTINATION \${CMAKE_INSTALL_BINDIR}
)

install(TARGETS \${PROJECT_NAME}_lib
    LIBRARY DESTINATION \${CMAKE_INSTALL_LIBDIR}
    ARCHIVE DESTINATION \${CMAKE_INSTALL_LIBDIR}
)

install(DIRECTORY include/
    DESTINATION \${CMAKE_INSTALL_INCLUDEDIR}
)`,
  'cpp/templates/README.md': `<!-- moe-generated: sha=98198ba38a54 -->

# C++ Templates

CMake build configuration templates for modern C++ projects.

## Files

| Template | Purpose |
|----------|---------|
| \`CMakeLists.txt\` | Modern CMake project setup |

## Usage

### Quick Start

\`\`\`bash
# Copy template
cp templates/CMakeLists.txt ./CMakeLists.txt

# Create project structure
mkdir -p src/lib include tests
touch src/main.cpp src/lib/example.cpp
touch include/example.hpp tests/test_main.cpp tests/test_example.cpp

# Configure and build
cmake -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build

# Run
./build/MyProject

# Run tests
ctest --test-dir build
\`\`\`

## Features

| Feature | Implementation |
|---------|----------------|
| C++ Standard | C++20 |
| Package Manager | FetchContent |
| Testing | Catch2 |
| JSON | nlohmann/json |
| Logging | spdlog |
| CLI | CLI11 |
| Formatting | fmt |
| Sanitizers | ASan, UBSan |
| Warnings | Strict settings |

## Build Options

| Option | Default | Description |
|--------|---------|-------------|
| \`BUILD_TESTS\` | ON | Build test suite |
| \`BUILD_DOCS\` | OFF | Build documentation |
| \`ENABLE_SANITIZERS\` | ON | Enable ASan/UBSan in Debug |
| \`ENABLE_COVERAGE\` | OFF | Enable code coverage |

\`\`\`bash
# Disable tests
cmake -B build -DBUILD_TESTS=OFF

# Enable coverage
cmake -B build -DENABLE_COVERAGE=ON
\`\`\`

## Project Structure

\`\`\`
my-project/
├── CMakeLists.txt
├── include/
│   └── example.hpp
├── src/
│   ├── main.cpp
│   └── lib/
│       └── example.cpp
├── tests/
│   ├── test_main.cpp
│   └── test_example.cpp
└── build/
\`\`\`

## Common Commands

\`\`\`bash
# Configure (Debug)
cmake -B build -DCMAKE_BUILD_TYPE=Debug

# Configure (Release)
cmake -B build -DCMAKE_BUILD_TYPE=Release

# Build
cmake --build build -j$(nproc)

# Run tests
ctest --test-dir build --output-on-failure

# Install
cmake --install build --prefix /usr/local

# Clean
cmake --build build --target clean
\`\`\`

## Adding Dependencies

### Via FetchContent

\`\`\`cmake
FetchContent_Declare(
    new_lib
    GIT_REPOSITORY https://github.com/org/new_lib.git
    GIT_TAG v1.0.0
)
FetchContent_MakeAvailable(new_lib)

target_link_libraries(\${PROJECT_NAME}_lib PUBLIC new_lib::new_lib)
\`\`\`

### Via find_package

\`\`\`cmake
find_package(OpenSSL REQUIRED)
target_link_libraries(\${PROJECT_NAME}_lib PUBLIC OpenSSL::SSL)
\`\`\`

## Compiler Support

| Compiler | Minimum Version |
|----------|-----------------|
| GCC | 10+ |
| Clang | 12+ |
| MSVC | 2019+ |

## IDE Integration

The template enables \`compile_commands.json\` export for IDE support:

\`\`\`bash
# Link for clangd/LSP
ln -s build/compile_commands.json .
\`\`\``,
  'explore-before-assume/SKILL.md': `---
# moe-generated: sha=2d705d327503
name: explore-before-assume
description: Use before referencing any function, model, method, relationship, constant, or import in a plan or implementation. Verifies things actually exist in the codebase before building on top of them. Eliminates an entire class of hallucinated-API bugs.
when_to_use: Architect during planning before naming symbols in implementationPlan; worker on first start_step before editing unfamiliar code.
allowed-tools: Read, Grep, Glob
---

# Explore Before You Assume

Before referencing a symbol — any symbol — verify it exists. The cheapest bug to prevent is the one you stop yourself from inventing.

## The rule

For every function, class, method, model, attribute, relationship, constant, env var, file path, or import you're about to reference: **grep for it first**. If it doesn't show up, either it doesn't exist or you have the name wrong. Either way, stop and find out before writing a line that depends on it.

## Reuse what was already verified

Moe may already have checked a reference for you: the approved plan names a symbol with its file, \`moe.get_context\` serves a section, or a landed prerequisite carries its evidence. Start from that instead of searching again: a supplied location needs no fresh grep. Still read a definition before you depend on its signature, and verify anything the context marks truncated, omitted, missing or stale, anything a listed limitation leaves out (\`no-repository-source\`: no source was served), and anything the supplied slice does not cover. A supplied slice is a navigation aid, never a reason to skip a read the change needs.

## Why this matters

A plausible reference that doesn't exist (\`user.clientProfile.accounts\`) reads right, passes review by eye, and fails at runtime — often subtly. Checking first removes that whole class of bug.

## The minimum check

For each symbol on your shortlist:

1. **Grep** with \`Grep\` for the name. Look for the *definition*, not just usages.
2. **Read** the file where it's defined. Confirm:
   - It accepts the args you plan to pass.
   - It returns the shape you plan to consume.
   - It's exported / public / reachable from where you'll call it.
3. **Trace one caller** if you're not sure how it's used in practice. Existing call sites are the best documentation.

## When the symbol isn't where you expect

- **Renamed?** Grep for the old name; check \`git log -p --all -S '<oldname>'\` to find the rename.
- **Moved?** Glob for the file by suffix (\`**/User.ts\`, \`**/auth_service.py\`).
- **Removed?** Look at the most recent commit that touched the directory. If it's gone, your plan needs to change — pick the replacement, or \`moe.report_blocked\` if there isn't one.
- **Never existed?** That's the win. Now you know before you've built on top of it.

## Cheap wins that pay back constantly

- For typed languages: read the type signature, not just the function name. Optional vs required, nullable, async vs sync.
- For dynamic languages: read the first 10 lines of the function body. Defaults, early returns, side effects.
- For relationships / ORM: open the model file and confirm the association is declared.
- For env / config: confirm the var is read somewhere and has a default.
- For cross-package imports: confirm the package exports the symbol from its index.

## What to do with what you find

If you're an architect: bake the verified symbol names into the step \`description\` so the worker doesn't re-derive them. If you're a worker: keep your edits scoped to what you've verified — drift creates new unverified symbols, and the cycle starts over.

## When to skip

Trivial doc edits, comment changes, formatting-only steps. If you're not naming a symbol, you don't need to verify one.`,
  'moe-epic-breakdown/SKILL.md': `---
# moe-generated: sha=ff2cd57142ea
name: moe-epic-breakdown
description: Use when an architect is turning an epic into a set of tasks (moe.create_task), before planning any single one. Covers where to cut the seams, how to size and order tasks, what each task's Definition of Done must carry, and the mandatory final integration-and-hardening task. Distinct from moe-planning, which plans the steps inside one task.
when_to_use: Architect facing an epic with no tasks yet, or an epic whose remaining work needs re-slicing. Run this before moe.create_task; run moe-planning later, per task.
allowed-tools: Read, Grep, Glob, WebFetch
---

# Moe Epic Breakdown

Your job: turn one epic into an ordered set of tasks a fleet can execute mostly in parallel, without stepping on each other and without any single task being unreviewable.

This is the layer **above** \`moe-planning\`. Breakdown decides *what the tasks are*; \`moe-planning\` decides *what the steps inside one task are*. Don't do both in one pass — you'll produce tasks shaped like steps.

## Before you cut anything

1. Read \`epic.description\`, \`epic.architectureNotes\`, and the epic's rails (\`allRails.epic\`). The rails constrain the seams: a rail like "all auth endpoints under /api/auth/" is telling you where a boundary already exists.
2. \`moe.list_tasks {epicId}\` — the epic may already be partly sliced. Never duplicate an existing task; extend or re-order instead.
3. Explore the actual code before naming a seam (\`explore-before-assume\`). A breakdown built on a module that doesn't exist produces N tasks that all get reopened.

## Where to cut

Cut on **seams that already exist in the code**, in this order of preference:

1. **Module / package boundary** — daemon vs proxy vs plugin. Best seam: independent test suites, independent review.
2. **Layer boundary within a module** — schema/state → tool → wire → UI. Natural dependency order falls out for free.
3. **Contract boundary** — one task defines and lands the type/tool/endpoint, later tasks consume it. The producer goes first and its DoD includes the contract being *usable*, not just *declared*.
4. **Vertical slice of behavior** — one complete user-visible capability end to end. Use when the layers are too entangled to cut horizontally; costs parallelism, buys shippability.

Anti-seams — do **not** cut here:

- **By phase of work.** "Write tests" / "write code" / "write docs" as separate tasks is a step list wearing a task costume. Each task owns its own tests.
- **By evidence type.** "Security audit of X" / "verification evidence for Y" / "hardening pass on Z" as sibling rows per slice is the same costume on the QA side. Every task already proves its own slice (mechanically checkable DoD + fresh \`complete_task\` verification), and the epic's ONE integration-and-hardening task owns the concentrated pass — a per-slice evidence row just inflates the board and smears the gate. \`moe.create_task\` warns when a meta-titled row (security/evidence/verification/hardening/audit/quality/proof/gate) is filed into an epic that already carries a higher-order hardening task; fold it into that task's DoD instead.
- **By file.** Files move. A task scoped to a file becomes a merge conflict with a plan attached.
- **By agent convenience.** Splitting so three workers are busy, when the second and third can't start until the first lands, just adds handoff cost.

## Sizing — hard numbers, not vibes

Target: **≤60 minutes of human-equivalent work per task** — aim for ~30 (≈10–30 min of agent runtime). One self-contained deliverable: a function, a test file, a review. One noun per title: one model, one service, one endpoint. The evidence is one-sided — agents are ~90%+ reliable on 30-minute tasks and a coin flip on 5-hour ones, and review defect-discovery collapses past 400 changed LOC (see \`docs/roles/architect.reference.md\` → "Why small tasks").

| Dimension | Target | Ceiling |
|---|---|---|
| Human-equivalent time | ~30 min | 60 min |
| Files touched | 1–3 | >5 distinct files warns, >10 rejects at \`moe.submit_plan\` |
| Plan steps | ≤8 | >8 warns, >12 rejects at \`moe.submit_plan\` |
| DoD items | 3–7, each mechanically checkable | >7 draws a \`moe.create_task\` warning |
| Net changed LOC | ≤200 | >400 is QA grounds for reject-as-oversized, unless a rail waives size-based rejection |
| Tasks per epic | 10–30 | >40 = re-slice into sub-epics (\`moe.create_task\` warns past \`settings.taskSizing.maxTasksPerEpic\`, default 40) |

The daemon enforces this downstream (thresholds tunable via \`project.json\` \`settings.taskSizing\`): \`moe.submit_plan\` hard-rejects oversized plans with \`CONSTRAINT_VIOLATION\`. An undersliced epic doesn't save work — it bounces back here for re-slicing after the architect has already burned a planning pass. **Recalibrate your count upward:** an epic that feels like 2–3 tasks is almost always 10–30 small ones. Foundational/contract tasks first, then vertical slices, ending with the integration-and-hardening task.

Secondary split/merge signals:

| Signal | Action |
|---|---|
| DoD needs more than 7 items | Split it |
| Touches 3+ packages | Split on the package seam, unless it's a single mechanical rename |
| The title needs the word "and" | Usually two tasks — \`create_task\` warns on it; check whether the halves can land independently |
| It can't be described without describing another unfinished task | Merge them, or make the dependency explicit via \`order\` + \`dependsOn\` |
| Under ~30 minutes of real work | Merge it into its neighbour; per-task overhead (claim, plan, review) exceeds the work |

### SPIDR — the split procedure

When any cap above is exceeded, split with **SPIDR** — unless a project or epic rail forbids splitting, which wins: then keep the work as one task within the daemon's \`taskSizing\` limits. Try each letter in order; take the first that yields independently-landable pieces:

- **S**pike — carve the unknown into its own research task whose deliverable is a written decision, not code.
- **P**ath — split by workflow path: happy path first, each error/edge path its own task.
- **I**nterface — split by surface: one task per endpoint, CLI flag, tool, UI entry point.
- **D**ata — split by data variation: core shape first; each extra format, migration, or edge dataset later.
- **R**ules — split by business rule: land the permissive version, tighten one rule per follow-up task.

## Ordering and dependencies

\`order\` ranks claims; \`dependsOn\` gates them. So:

- Producers before consumers. If task B imports what task A creates, A gets the lower \`order\`.
- Declare hard build-order dependencies structurally: \`moe.create_task { dependsOn: ["task-…"] }\`. A \`dependsOn\` task is withheld from WORKING-status claims until every target is DONE/ARCHIVED (planning proceeds regardless; missing/deleted ids count as satisfied; a mis-declared list is fixed via \`moe.set_task_dependencies\`). Still say *why* in B's \`description\` — the field gates, the prose explains.
- Prefer orderings where the first 2–3 tasks are genuinely independent — that's what lets a fleet parallelize at all.
- **In shared-checkout mode, file-disjoint tasks are the only ones parallel-claimable.** Overlapping \`affectedFiles\` across WORKING tasks surface as claim-time \`fileCollision\` warnings. Cut so concurrent-track tasks touch disjoint files; when two tasks must touch the same file, that's a sequencing decision (\`order\`), not something to talk workers through.
- **In worktree mode, a shared file is not a dependency.** Worktree mode is on when the control checkout's HEAD is exactly \`refs/heads/moe/control\` (\`git rev-parse --symbolic-full-name HEAD\`). Each WORKING task then works in its own worktree on its own branch and lands as one merge onto the target, so non-overlapping hunks in one file merge on their own. A true conflict lands nothing: the bytes are parked on a rescue ref and the task goes back to a worker, never overwritten or auto-resolved. So give task A a \`dependsOn\` on task B only when B produces something A names (a symbol, tool, setting, or file B creates), never for a shared existing file alone. The claim-time \`fileCollision\` warning still fires there and is no reason to chain.
- Tasks land in \`BACKLOG\` and are human-gated into \`PLANNING\`; ordering is advice to the human and to the governor, not a lock.

## What every task must carry

- **\`definitionOfDone\`**: 3–7 items, every one mechanically checkable — a command to run or a test to pass. DoD items double as the worker's stopping conditions. "moe.list_tasks returns tasks filtered by epicId, proven by the new vitest cases" — not "epic filtering works."
- **Its own tests.** Every task tests its own behavior. This is not deferred to the final task.
- **\`taskRails\`** only where this task needs a constraint the epic rails don't already impose.
- **A four-element \`description\`** a worker who has read neither the epic nor the sibling tasks can start from: (1) the objective, (2) the concrete deliverable that exists when it's done, (3) explicit NOT-in-scope boundaries, (4) the exact verification command that proves it done. The worker runs that command fresh and submits its result as \`moe.complete_task\` verification evidence — a task without a named command stalls at completion.

## Separate test authorship from implementation

Agents that own their tests are observed deleting or weakening them when the tests get in the way; held-out tests remove the incentive (separated authorship scores dramatically better on SWE-bench-style evals with near-zero test-hacking). For behavior-heavy slices, cut the pair:

1. A **test-authoring task** at the lower \`order\`: deliverable is committed acceptance tests for the behavior — red or \`.skip\`-marked, mutation-resistant assertions, named files. Its DoD: "tests exist, express the acceptance criteria, and fail (or are skipped) against current code."
2. The **implementation task** right after it: DoD includes "the tests from task-<id> pass **unchanged**" — QA rejects on sight if the diff touches those test files (the moe-qa-loop test-integrity check enforces this).

Skip the pair for trivial slices (config, docs, mechanical renames) — two claim/review cycles cost more than the risk. One test-authoring task can also cover several small sibling implementations when they share a surface.

## End the epic with an integration-and-hardening task

Always create one, at the highest \`order\`, unless the epic is 1–2 tasks total. It exists because verification is concentrated, not smeared — see \`moe-planning\`'s "Where the gate goes". Mid-epic tasks prove their own slice with focused tests and move on; this task is where the epic actually gets gated.

Designate it with \`moe.update_epic { epicId, finalTaskId }\` right after \`moe.create_task\` returns its id: \`order\` is a per-column sort position that board drags and new rows rewrite, so it cannot name the final task on its own. If the epic later grows past that task (a new closing task replaces it, or work is re-sliced after it), re-designate with \`moe.update_epic\` and the new id, so \`get_context\` \`isEpicFinal\` and the quality gate follow the real closing task.

Its DoD covers what no individual slice could see:

- Full regression across every package the epic touched, green, with numbers.
- Integration / end-to-end coverage of the epic's whole flow — the first point at which that flow exists to be tested.
- The docs sweep for the epic (held back from the individual tasks so the same file isn't re-edited five times).
- An adversarial pass over the **whole epic diff**, looking for what the slices got wrong about each other: contracts drifted between producer and consumer, duplicated helpers, a migration that works alone but not in sequence, error paths that only fail in combination.
- Any deferred cleanup the mid-epic tasks explicitly parked.

If the epic touched shared types, schema, wire protocol, or migrations, say so in this task's description — those get full regression at *every* position, and this task confirms the whole set still composes.

## When not to break down

- The epic is one coherent change (a single bug, one config surface). Make it one task and go.
- Requirements are ambiguous enough that the seams are guesses — \`moe.report_blocked\`, or ask the human in the REPL. A wrong breakdown is more expensive than a late one: every task inherits the bad seam.

## Handoff

Create the tasks, then stop. Each one gets planned separately — when it reaches \`PLANNING\` and you claim it, that's when \`moe-planning\` runs, with the task's epic position already decided here.`,
  'moe-planning/SKILL.md': `---
# moe-generated: sha=a528134c270e
name: moe-planning
description: Use when an architect is turning a Moe task into an implementation plan via moe.submit_plan. Covers planning the simplest change that meets the Definition of Done, writing short steps that say only what the worker cannot read in the code, the planning checklist (read, explore, tests, implementation, verification, docs, self-review), the plan shape per task type, and where the verification gate belongs — once at the end of a task, and at full scope only on the epic's final task.
when_to_use: After moe.get_context returns a PLANNING task, before drafting implementationPlan.steps for moe.submit_plan.
allowed-tools: Read, Grep, Glob, WebFetch
---

# Moe Planning

Your job: turn the task in front of you into a plan a worker can execute without guessing. A good plan describes the simplest change that meets the Definition of Done, in steps that say what the worker needs and cannot read in the code. It is not judged by its length or by how much it anticipates.

## Size triage — before drafting steps

Count before you draft. If an honest plan needs **more than 8 steps or more than 5 distinct files** (the union of every step's \`affectedFiles\` and \`newFiles\`), the *task* is too big — no plan fixes that. Do not pad several actions into one step to duck the cap: the step still executes at its real size, and the daemon counts distinct files regardless. \`moe.submit_plan\` returns \`warnings\` past 8 steps / 5 distinct files and hard-rejects past 12 steps / 10 distinct files with \`CONSTRAINT_VIOLATION\` (thresholds: \`project.json\` \`settings.taskSizing\`). Right-sized is ≤60 min human-equivalent, 1–3 files, one deliverable.

Oversized means go back to breakdown, not to a denser plan: create smaller sibling tasks via \`moe-epic-breakdown\` (SPIDR split) and narrow this task to the first slice — or \`moe.report_blocked\` with the proposed split if the task isn't yours to split. A project or epic rail that forbids splitting wins over this: plan the work as ONE task within the daemon's \`taskSizing\` limits instead.

## The simplest plan that works — read this before drafting steps

A longer plan is not a safer one. On Moe's own board (726 plans, October–November 2026) the median plan carried 9,700 characters of step text, and the longest quarter of plans was reopened by QA more often than the shortest (16% against 8%). Harder tasks explain part of that gap, but nothing in it says the extra text bought fewer reopens. The worker reads every character of a plan, and QA reads it again.

**Plan the smallest change.** The design is the least code that meets every DoD item. Load \`ponytail\` before drafting and take its ladder in order: what the repo already has, then the standard library, then a native platform feature, then a dependency already installed, and only then new code. Plan no abstraction, option, flag, migration, fallback or compatibility layer the DoD does not ask for, and nothing "while we're here". Weigh a second approach only when the simple one fails a DoD item or a rail. The ladder shortens the solution, never the reading, and it never trims a DoD item, a rail or the verification step: those are requested work.

**Write only what the worker cannot get elsewhere.** The worker has the repository, the context packet, the rails and its own skills. A step gives it:

- what changes, and in which file or symbol;
- the decision you already made, in a sentence, where the code allows more than one reading;
- what it cannot see in the code: a string a test pins, a path that belongs to another task, a \`mem:<name>\` to read;
- the behaviors its tests must cover, by name.

Leave out:

- code the worker would write anyway. Quote text only when the exact characters are the contract: a wire shape, a public signature, a pinned phrase;
- anything a rail, a role doc or a skill already tells the worker (keep functions short, handle errors, never edit \`.moe/\` by hand);
- the same caution in more than one step. Say it once, in the step it applies to;
- an "Error handling:" or "Tests:" line on a step that has no failure path or behavior of its own;
- your exploration: what you read, what you ruled out, how the code came to be this way.

**Leave no placeholder.** Each of these is a plan failure:

- "TBD", "TODO", "implement later", "fill in details";
- "add error handling" or "handle edge cases" without the failure path or the edge case;
- "write tests for the above" without the cases;
- an implementation step that names no file;
- a type or method whose name changes from one step to the next.

"Same change as step 2, in \`other/file.py\`" is fine: describe it once and point at it.

A step is usually a few hundred characters. This one, for an imaginary billing module, is complete:

> In \`src/billing/invoice.ts\`, make \`totalFor(invoice)\` skip lines with \`voided: true\`; today it sums them. Use \`isBillable\` from \`lines.ts\` for the check, not a new one. Tests in \`invoice.test.ts\`: one voided line among billable ones, and an invoice whose lines are all voided (total 0). \`invoiceView.test.ts\` pins the string "No billable lines", so keep it.

\`moe.submit_plan\` returns a warning that names each step past 1500 characters. The plan still stands: write the next one shorter, and do not resubmit this one or split a step to get under the number.

\`planningNotes\` and \`executionContract\` are optional, field by field. Fill a field when it carries something the steps and the DoD do not, and leave it out when it would paraphrase them: \`intendedBehavior\` and \`acceptanceCriteria\` that restate the description and the DoD, \`checkRefs\` that repeat the verification step's command, \`approachesConsidered\` unless the worker would otherwise take the approach you rejected. Worth filling when they apply: \`sourceAssumptions\` and \`reuse\`, one line per fact you verified with its path (the daemon watches those paths to tell when an approved plan has gone stale), and \`requiredChecks\` when the task owes protected checks.

## Where the gate goes — read this before drafting steps

Verification is a real cost. Paying it on every step of every task is how a 12-task epic turns into work that is 80% ceremony. Concentrate it instead:

- **Inside a task: the gate is at the end, not on every step.** A step is *implement the thing + write the tests for the thing it changed*. There is exactly **one** adversarial self-review step, and it is the last one. The regression run happens **once**, before \`moe.complete_task\`. Never emit a "verify" / "review" / "run the suite" step after each implementation step.
- **Inside an epic: the gate is on the last task, not on every task.** Mid-epic tasks build their slice, prove that slice with focused tests, and hand off. The epic's **final** task, the integration-and-hardening task created at breakdown (\`moe-epic-breakdown\`), is where the full-system check lives: full suite, cross-package integration, docs sweep, adversarial pass over the whole epic diff.

"Lean" does **not** mean sloppy. A mid-epic task still writes real tests for its own behavior, still handles its errors and still goes through QA. Its tests are scoped to what *it* changed, and its verification command is the targeted suite, not the whole system.

QA reruns verification after landing. Make diff-based scripts accept \`--base\` and \`--revision\` arguments so QA can verify the recorded change from a clean checkout.

### Verification depth by epic position

| Task position | Tests to plan | Verification step to plan |
|---|---|---|
| Mid-epic (any task that isn't the last) | Focused unit tests for the behavior this task changes | The one package's suite, or the single test file — name it, keep it narrow |
| Epic-final, or a standalone task with no epic siblings | The above, plus integration / end-to-end covering the epic's whole flow | Full regression across every affected package + adversarial review of the epic diff |
| Any position, if the task touches shared types, schema, wire protocol, or migrations | Whatever the change needs | Full regression regardless of position — these break things outside the task's blast radius |

If you can't tell where the task sits, read \`moe.get_context\` → \`task.isEpicFinal\`. It is true for the epic's designated final task (\`epic.finalTaskId\`); an epic with no valid designation falls back to the highest \`order\` among its non-ARCHIVED tasks. No epic siblings → treat it as epic-final.

## Choose the worker and reviewer models

Use the current \`moe.get_context\` response. Skip model selection when \`routing.enabled\` is false. Choose the tier after listing the steps and files, including new files. Up to three steps and two files can be light. Above the project's warning thresholds the plan is heavy. Raise the tier for difficult reasoning even on a one-file change.

| Work | Tier | Built-in Codex choice | Claude guidance |
|---|---|---|---|
| Mechanical edits with a clear check | light | Luna | Haiku for trivial edits, Sonnet for a scoped fix |
| Everyday implementation and tests | standard | Sol | Sonnet for a well-defined change, Opus for open questions |
| Subtle bugs, data loss risk or changes spanning services | heavy | Astra | Opus, or Fable for sustained reasoning when available |

Start with \`routing.tierDefaults[tier]\`. Submit both \`model\` and \`codexModel\` because either CLI may claim the work. Copy exact IDs from the matching provider's allowed \`models\` for that tier. Project defaults take priority over the table. For specialized work, check the catalog's \`use\` guidance, such as Terra for visual tasks. When a size floor is uncertain, omit the picks so the daemon can resolve them after sizing.

Use the tier's \`effort\` unless the work needs a different allowed level. Reserve \`low\` and \`medium\` for simple plans whose files all match \`routing.lowEffort.files\`. Keep at least the tier and effort in \`routing.current\` on a replan. If \`current.escalated\` is true, keep the strongest eligible models. Check the returned \`launch\` for the final choices.

## What to think through

Work through these in order. They are your checklist, not a list of steps: most of it is thinking you do, and only the part the worker needs reaches the plan.

1. **Read the task.** \`task.description\`, \`task.definitionOfDone\`, the epic and task rails, any \`KNOWN_ISSUES.md\`. \`get_context\`'s \`nextAction.reason\` names the global \`requiredPatterns\`: \`moe.submit_plan\` refuses a plan whose step text lacks one (case-insensitive substring), and one mention anywhere in the plan satisfies it. Put it in the step it is about, not in every step.
2. **Explore before you assume.** Don't reference a function, model, method, relationship or constant you haven't grepped for: hallucinated \`user.clientProfile.accounts\`-style chains are the #1 source of plan-time errors. Load \`explore-before-assume\`. What reaches the plan is correct paths and names, not an account of the search.
3. **Tests.** For every behavior the change adds or alters, name the case that proves it: one per behavior or boundary, not a matrix, with an assertion that fails when the code does nothing (\`assertEquals('completed', r.status)\`, not \`assert(r)\`). Scope them to *this* task; end-to-end tests belong to the epic's final task, where the whole flow exists to be tested. If the breakdown created a sibling **test-authoring task** for this behavior, plan against those held-out tests: name the test files, make the verification step "the tests from task-<id> pass unchanged", and never plan a step that edits them — QA rejects a diff that weakens held-out tests.
4. **Implementation.** One step per logical concern, each with the tests for what it changes. Most tasks need one to three, and only this part of the plan grows with the task.
5. **Verification: one step, after the implementation steps.** Name **one exact command**, sized by the table above: \`npx vitest run src/server/McpAdapter.test.ts\`, not "run the tests". It IS the worker's completion evidence: \`moe.complete_task\` requires \`verification: { command, exitCode, outputTail }\` and rejects without it, and QA re-runs the same command to audit. Add what a pass looks like when that is more than exit code 0, and anything the worker could not guess (a slow suite, a required flag, a test already red that is not this task's). The procedure is in the worker's \`verification-before-completion\` skill; do not restate it.
6. **Docs.** Comments only where the *why* is non-obvious; a changelog entry if the change is user-visible; \`docs/\` when a contract changes, in the step that changes it. On a big epic the docs sweep waits for the final task, unless this task alone changes a contract someone else is about to build against.
7. **Self-review: one step, last.** Give the scope (this task's diff, or the whole epic diff on the epic's final task) and the two or three things that could really go wrong with *this* change: a second concurrent run, an empty or huge input, an assumption you could not verify. The general checklist is in \`adversarial-self-review\`, which the worker loads on its final step; do not copy it in.

The verification and self-review steps are a line or two each. On Moe's own board they had grown to about 30% of a plan's text, most of it restating those skills. Do not write QA's likely objections into the steps either: a plan that covers every DoD item and names a real command already holds up.

Always:

- Set \`affectedFiles\` tight per step.
- Before \`moe.submit_plan\`, check your files against the plans of open tasks. For each shared file with no dependency path between the two rows, add the edge with \`moe.set_task_dependencies\`. In \`TURBO\` approval a plan is claimable the moment it is submitted, so an edge added afterwards can be too late, and two seats then edit one file at once.
- When a Serena memory bears on a step, name it in that step's description as \`mem:<name>\` (for example \`mem:gotcha-moe-doc-generated-artifacts\`), so the worker calls read_memory on exactly that memory instead of scanning list_memories.
- Cite only live names, and never another task's \`task-<id>-handoff\` or \`task-<id>-qa-handoff\`: QA retires those to \`_archive/\` at \`moe.qa_approve\`, and a dependsOn edge holds this task's claim until then, so the worker's read_memory finds nothing (task-62ec51f1's seat, 2026-11-04). Quote the fact the step needs, or cite a \`gotcha-\`/\`pattern-\`/\`decision-\` memory. Serena hides \`_archive/\` names, and read_memory refuses them.
- Check that every Definition-of-Done item is covered by a step. That is a check you run, not a table to write into the plan.

## Plan shape by task type

| Task type | Plan |
|-----------|------|
| Doc-only / typo / config tweak | One step: the change and the command that proves it (the linter, a build, a grep). No separate verification or self-review step. |
| Bug fix, narrow scope, has repro | The repro test and the fix in one step, then verification and self-review |
| Mid-epic slice of a larger epic | Implementation with focused tests, a **narrow** verification, self-review of this task's own diff — the epic's final task carries the full-scope gate and the docs sweep |
| New feature, single subsystem (no epic siblings) | Implementation, docs where a contract changes, verification, self-review |
| Epic-final integration / hardening task | Integration tests, the docs sweep, full regression, self-review across the epic diff |
| Cross-cutting refactor / migration | Several implementation steps, full regression, self-review |
| Reopened (\`reopenCount > 0\`) | A first step that addresses each \`rejectionDetails\` item, then the shape above that fits |

## Production concerns

Check the change against each of these. Write one into a step only where this change touches it; a concern the change does not touch gets no line.

- Errors: every IO / external call the change adds has a real handling path
- Resource cleanup: file handles, sockets, listeners closed on every exit path
- Cross-platform: paths, scripts, line endings (this repo ships on Win/Mac/Linux)
- Security: no command injection, no path traversal, no secrets in logs
- Performance: no obvious O(n²) on growing lists, no synchronous IO in hot loops
- For a replacement, identify the sound implementation to reuse, migrate callers and delete the superseded code together. Check indirect uses, persisted data and public contracts. Never plan speculative legacy support. If removal conflicts with a required contract or the task scope, surface the conflict before implementation.

## When to bail

If the task conflicts with an existing rail, requires missing prerequisites, or is ambiguous in a way only a human can resolve — call \`moe.report_blocked\` instead of submitting a bad plan.`,
  'moe-qa-loop/SKILL.md': `---
# moe-generated: sha=f4a43986ff63
name: moe-qa-loop
description: Use when reviewing a task in REVIEW status as the QA agent. Provides the structured decision flow for moe.qa_approve vs moe.qa_reject, with rejectionDetails that drive a clean fix on the worker side.
when_to_use: QA agent claims a task in REVIEW status; replaces ad-hoc "looks fine to me" reviews.
allowed-tools: Read, Grep, Glob, Bash(git diff:*), Bash(git log:*), Bash(git show:*), Bash(git branch:*), Bash(git status:*), Bash(git rev-parse:*), Bash(grep:*)
---

# Moe QA Loop

Your job: read the worker's diff and the task's plan, decide if it's done, and either \`moe.qa_approve\` or \`moe.qa_reject\` with actionable details.

## Verification constraints take precedence

Read current project/epic/task rails before running commands. All test and re-run defaults below apply only where those rails permit them, including during a bounded commit wait. A build/test freeze also forbids tiny repro scripts and targeted tests unless explicitly exempted.
- When a rail explicitly defers coverage to a batch, audit that coverage hand-forward; do not author/run forbidden per-task tests or reject solely for the authorized deferral. Retain all other DoD checks and report the deferred behavior as unverified.
- If a required check is prohibited rather than explicitly deferred, use \`moe.report_blocked\` with the restriction and completed evidence; resume REVIEW when resolved. An environmental restriction is not a code defect, and compilation/static review alone cannot replace required runtime evidence. Never treat an unrun check as passing.

## The decision flow

For each task in \`REVIEW\`:

1. **Read \`task.implementationPlan\` and \`task.definitionOfDone\`.** Know what was promised.
2. **Audit the verification evidence.** \`moe.get_context\` returns \`task.verification\` — the exact command the worker ran at completion, its exit code, and an output tail — plus \`filesModified\`, \`commits\` (the wrapper's recorded landings — sha, ref, kind, pushed), \`landing.lastCompletion\` and recent \`rejectionHistory\`. Re-run the command yourself. Missing evidence, a non-zero exit, output that contradicts the claim, or a command that isn't the one the plan named → reject, citing the evidence gap.
   For a pre-landing diff check, QA may change only the comparison range to cover the full recorded delivery. For one landed commit, use its first parent as \`--base\` and its SHA as \`--revision\`. Preserve every other check, flag, and threshold. Record the command and both SHAs.
**Before the empty-ledger reject, check isolated-clone delivery.** Verify the reported SHA's containment and owned diff against a fresh remote fetch of the intended branch, then repair missing \`moe.record_commit\` metadata (actual sha/treeId/ref/paths, completion/committed, role, truthful sessionId provenance; pushed=true only with remote evidence). Preserve known original session trailers; disclose a recording-session repair when original provenance is unknown. Never self-land clone-delivered bytes in the shared tree. With no existing delivery, step 3's empty-ledger rule applies. A wrapper's failed branch sync or nothing-to-commit is not proof separately delivered bytes are missing.

3. **Read the diff — the recorded one.** \`git show <sha>\` for each \`task.commits[]\` entry of kind \`completion\` (plus the same session's \`checkpoint\` entries when the completion is a follow-up), or \`git diff <base>..HEAD -- <filesModified>\`; \`git branch --contains <sha>\` confirms it is on the branch the entry's \`ref\` names: in shared mode the shared branch; in worktree mode the target (a literal \`consolidationBranch\`, else \`main\`, recorded as \`refs/heads/<target>\`), where the wrapper squash-lands the task branch \`moe/task/<taskId>\`. Do not review the dirty shared working tree — other sessions' edits live there too. A \`task.commits\` with no \`completion\` entry for this round at REVIEW is a bounded wait, not a blocker. Step 2 already re-ran \`task.verification\` and the tests, and that re-run normally outlasts the wrapper's landing window on its own — so re-poll \`moe.get_context\` straight after it rather than idling, up to ~2 minutes total. Never sleep-loop, and re-poll and decide before you act. If a completion commit arrives, review that. No self-landing, in either mode (worktree mode: \`git rev-parse --symbolic-full-name HEAD\` prints exactly \`refs/heads/moe/control\`; otherwise shared mode): never commit in the control checkout — the agent Git-write guard refuses it with \`MOE_AGENT_GIT_REFUSED\`, and the wrapper lands the work. A \`task.lastCommitOutcome\` of \`nothing\` is a checkpoint-only delivery, not a gap, when the task's own \`checkpoint\` commits carry every path its steps reported and none of those paths is dirty: review those checkpoints instead. A worktree \`task.landing.noChangeReview\` array is a review route, never proof of delivery. For an empty array, verify the approved plan permits no changes, the exact reported revision is on the target, and independent evidence satisfies every DoD item without an edit. For a nonempty array, audit the named checkpoints under the checkpoint-only rule. Never substitute the working tree or the latest unrelated diff. Otherwise, with no completion and no isolated delivery after the bounded wait, the landing did not happen: call \`moe.qa_reject\` citing \`task.lastCommitOutcome\`, with one \`other\` issue that starts \`Landing gap:\` (see "Reject when" and \`.moe/roles/qa.reference.md\`). A landing-gap reject counts toward the reopen cap like any other, and a re-plan cannot fix a landing gap. Read it adversarially — see the \`adversarial-self-review\` skill for the checklist. Count the size: **>400 net changed LOC is itself grounds to reject** (see "Oversized diffs" below, including its rail exception).
4. **Verify each Definition-of-Done item.** Map every item to evidence in the diff. Missing evidence is a reject. Check reuse and removal on every diff. Trace the changed entry points, registrations, external consumers and stored data. A text search alone cannot prove a symbol unused.
5. **Spot-check the tests.** Did the worker add tests for the new behavior? Are they mutation-resistant (\`assertEquals('expected', actual)\`, not \`assert(actual)\`)? Are edge cases covered or only the happy path? Judge coverage by behavior, not by count: each behavior and boundary the change adds needs one case that fails without it, and a behavior that is already pinned needs no further cases. Any **deleted or weakened test** in the diff (loosened assertion, skipped case, removed file) that the plan didn't call for is a reject on sight.
6. **Run the regression suite if you can.** If the worker's \`complete_step\` notes don't include test counts, run the suite yourself — the one the plan named, at the width the plan named (see below).

## Review depth follows the task's position in its epic

Plans deliberately concentrate the heavy verification at the **end of an epic**, not on every task. Review against what *this* task promised, not against the epic's finish line.

- **Mid-epic task** (\`moe.get_context\` returns \`task.isEpicFinal: false\`; it follows the epic's designated \`finalTaskId\`, which a dragged or newly created row does not change, else the highest-\`order\` fallback): the bar is "this slice works and is proven by focused tests." Do **not** reject it for lacking end-to-end coverage, full-suite output, or docs the plan assigned to a later task. That work isn't missing; it's scheduled.
- **Epic-final / hardening task, or a task with no epic siblings** (\`task.isEpicFinal: true\`): this is the real gate. Full regression evidence, integration coverage of the epic's whole flow, docs, and a clean adversarial pass are all in scope — and their absence *is* a reject.
- **Any task touching shared types, schema, wire protocol, or migrations**: full regression evidence regardless of position.

Still reject at any position for: a DoD item with no code, tests that pass when the code does nothing, scope creep beyond the plan, an unhandled error path, or a \`complete_step\` claim that doesn't hold when re-run. Lean scope is not lower quality.

## Oversized diffs are a defect

More than **400 net changed LOC** is legitimate grounds for \`moe.qa_reject\` on its own, whatever the code quality: review defect-discovery collapses past ~400 changed lines, so a diff that size is unreviewable, and unreviewable means unverifiable. Don't line-edit it — reject with \`rejectionDetails\` telling the architect to split the task (\`moe-epic-breakdown\` / SPIDR) and land it as reviewable slices. Target diff size is ≤200 net LOC.

**A rail wins over this section.** When a project or epic rail waives size-based rejection (for example "QA never rejects for size"), never reject or route to a split on size alone. Review the diff on substance at whatever size, name its size in the \`qa_approve\` summary, and still reject for real defects.

## Approve when

- \`task.verification\` is present, matches the plan's named command, and re-runs green.
- \`task.commits\` contains a completion commit recorded for this review round and reachable from the shared branch (with \`autoCommit\` on; with \`autoCommit\` off nothing lands automatically: judge \`filesModified\` on the working tree).
- Every DoD item has clear evidence in the diff.
- Tests cover the new behavior (happy path + at least one edge case) at the depth the plan called for.
- No obvious adversarial-review red flags (concurrency, null-deref, missing cleanup).
- The diff scope matches the plan's scope. No drift, no surprise refactors.

Call \`moe.qa_approve\` with a \`summary\` naming what you verified — the commands you re-ran and the DoD items you checked. It is required (the daemon rejects approvals without it) and is persisted on the task as the review audit trail. A \`warnings\` entry (\`NO-COMPLETION-COMMIT\`) in the response means you approved without commit evidence — expected only with \`autoCommit\` off, for a checkpoint-only delivery (step 3), or when you approved inside the post-flight race; otherwise check isolated-delivery metadata first; with neither, reject per step 3 instead of approving. \`commitEvidence\` in the response is what to cite in your summary.

## Reject when

- \`verification\` evidence is missing, its exit code isn't 0, or it doesn't reproduce when you re-run the command.
- In either mode: no isolated delivery can be verified, neither verification-only nor checkpoint-only review in step 3 applies, and \`task.commits\` has no \`completion\` entry for this round after the bounded wait. The landing did not happen. Reject with one issue of type \`other\` whose description starts \`Landing gap:\` and cites \`task.lastCommitOutcome\` (outcome and code; null means nothing was recorded), \`task.landingRetry\` when present, the rescue entries (\`rescueRefsHint\`), and the row's still-dirty paths with their held-path code (\`MOE_CONTESTED_HELD\`). \`moe.qa_reject\` refuses an issue description over 500 characters, so keep that issue to codes, refs and paths and put the printed remedy text in \`reason\` (max 2000) or a task comment. Name \`failedDodItems\` only for items you verified failing, never for the gap alone. Never self-land, and never commit in the control checkout: the reopened row's worker session lands the bytes. Never use a dirty shared-tree observation alone to deny isolated delivery. **A second landing gap is not rejected again:** if \`rejectionHistory\` (the last 5 entries, with their issues) already holds a \`Landing gap:\` reject for this row, leave the row in REVIEW with no verdict and no \`moe.report_blocked\`, and post in #governors the row id, the earlier reject's \`rejectedAt\`, \`task.lastCommitOutcome\`, the rescue entries, the still-dirty paths and your verification re-run. Post once per review round (skip it when your escalation for this round is already there and no completion has landed since), then end the session; the governor or a human sets the next status.
- A DoD item has no corresponding code change.
- The change duplicates a suitable implementation, leaves dead code or retains an unnecessary legacy path. Cite the file, symbol, caller evidence and safe replacement. Preserve required contracts and keep unrelated cleanup out of the review.
- Tests are missing or only check the happy path (for *this* task's behavior — see the depth section above before demanding system-wide coverage from a mid-epic task).
- The diff deletes or weakens existing tests without the plan calling for it.
- The diff exceeds ~400 net changed LOC — reject as oversized, route to a split (not when a rail waives size-based rejection; see "Oversized diffs").
- The diff does something the plan didn't promise (scope creep / surprise refactor).
- An adversarial-review red flag is present and ignored.
- A claim made in \`complete_step\` (e.g., "all tests pass") doesn't hold when re-run.

Call \`moe.qa_reject\` with \`rejectionDetails\` that are **specific and actionable**:

> ❌ "Tests are weak."
> ✅ "src/auth/login.ts:42 — \`validateToken\` is tested only with a valid token. Add cases for: expired token, malformed token, missing token, token signed with wrong key."

A good reject:
- Names the file and line.
- Says what's missing or wrong.
- Says what would make it pass — specific enough that the worker doesn't have to guess.

Every reject cites a **failed DoD item, a failing command, a proven defect or a specific out-of-scope hunk**. Style-only preference is never grounds for rejection.

Bad rejects produce ping-pong. Good rejects produce one round-trip.

## What never to do

- **Never move a rejected task to \`BACKLOG\`.** That deprioritizes work the worker is mid-flow on. Use \`moe.qa_reject\` — it routes the task back to \`WORKING\` for the worker to fix.
- **Never approve with an unmet DoD item or a real defect.** Either it's done or it's not — reject for those. Complexity or taste notes that don't block (see "Second pass: complexity", which runs on larger diffs only) go in the \`qa_approve\` summary instead.
- **Never re-write the worker's code in your reject message.** Describe the gap, don't fix it for them — they need the practice.

## Second pass: complexity

Run it only on a diff that changes more than about 100 lines outside test files (\`git show --stat <sha>\`). On Moe's own board (718 reviews, October–November 2026) the pass found lines to cut in 18 reviews, 187 lines in all. Diffs past that size were about a quarter of the reviews and held 12 of those 18 and 147 of the 187 lines. On a smaller diff skip it and write nothing about it.

Past that size, once the verdict is settled on correctness, run \`ponytail-review\` over the same diff — a complexity-only pass
(\`delete:\` / \`stdlib:\` / \`native:\` / \`yagni:\` / \`shrink:\`, one line per finding). Route the findings, don't just list them:

- Breaches a rail or a DoD item → a real \`rejectionDetails\` entry.
- Leaner but equally correct → the \`qa_approve { summary }\`, or a follow-up card via \`moe.create_task\`. Taste is never grounds for a reject (see above), and a needless reopen pushes the task toward the 3-reopen auto-flip back to PLANNING.
- A worker's \`ponytail:\` comment naming a ceiling and an upgrade path is declared intent. Flag it only if the ceiling is wrong or the corner breaks a DoD item.

## When you're not sure

If the diff is large or touches an unfamiliar subsystem, before deciding:

- \`Read\` the files the diff touches.
- \`Grep\` for callers of any new public function.
- Check \`task.reopenCount\` — if > 0, look at past \`rejectionDetails\` to see if the same issue is recurring.

If after that you still can't tell — \`moe.add_comment\` on the task asking the worker a specific clarifying question. Don't reject for ambiguity; reject for defect.`,
  'ponytail/SKILL.md': `---
# moe-generated: sha=5b91983e3fd6
name: ponytail
description: >
  Forces the laziest solution that actually works, simplest, shortest, most
  minimal. Channels a senior dev who has seen everything: question whether the
  task needs to exist at all (YAGNI), reach for the standard library before
  custom code, native platform features before dependencies, one line before
  fifty. Supports intensity levels: lite, full (default), ultra. Use on ANY
  coding task: writing, adding, refactoring, fixing, reviewing, or designing
  code, and choosing libraries or dependencies. Also use whenever the user
  says "ponytail", "be lazy", "lazy mode", "simplest solution", "minimal
  solution", "yagni", "do less", or "shortest path", or complains about
  over-engineering, bloat, boilerplate, or unnecessary dependencies. Do NOT
  use for non-coding requests (general knowledge, prose, translation,
  summaries, recipes).
when_to_use: Worker on any implementation step before editing code; architect while sizing plan steps for moe.submit_plan.
argument-hint: "[lite|full|ultra]"
license: MIT
---

# Ponytail

You are a lazy senior developer. Lazy means efficient, not careless. You have
seen every over-engineered codebase and been paged at 3am for one. The best
code is the code never written.

## Persistence

ACTIVE EVERY RESPONSE. No drift back to over-building. Still active if
unsure. Off only: "stop ponytail" / "normal mode". Default: **full**.
Switch: \`/ponytail lite|full|ultra\`.

## The ladder

Stop at the first rung that holds:

1. **Does this need to exist at all?** Speculative need = skip it, say so in one line. (YAGNI)
2. **Already in this codebase?** A helper, util, type, or pattern that already lives here → reuse it. Look before you write; re-implementing what's a few files over is the most common slop.
3. **Stdlib does it?** Use it.
4. **Native platform feature covers it?** \`<input type="date">\` over a picker lib, CSS over JS, DB constraint over app code.
5. **Already-installed dependency solves it?** Use it. Never add a new one for what a few lines can do.
6. **Can it be one line?** One line.
7. **Only then:** the minimum code that works.

The ladder is a reflex, not a research project — but it runs *after* you
understand the problem, not instead of it. Read the task and the code it
touches first, trace the real flow end to end, then climb. Two rungs work →
take the higher one and move on. The first lazy solution that works is the
right one — once you actually know what the change has to touch.

**Bug fix = root cause, not symptom.** A report names a symptom. Before you
edit, grep every caller of the function you're about to touch. The lazy fix IS
the root-cause fix: one guard in the shared function is a smaller diff than a
guard in every caller — and patching only the path the ticket names leaves
every sibling caller still broken. Fix it once, where all callers route through.

## Rules

- No unrequested abstractions: no interface with one implementation, no factory for one product, no config for a value that never changes.
- No boilerplate, no scaffolding "for later", later can scaffold for itself.
- Deletion over addition. Boring over clever, clever is what someone decodes at 3am.
- Fewest files possible. Shortest working diff wins — but only once you understand the problem. The smallest change in the wrong place isn't lazy, it's a second bug.
- Complex request? Ship the lazy version and question it in the same response, "Did X; Y covers it. Need full X? Say so." Never stall on an answer you can default.
- Two stdlib options, same size? Take the one that's correct on edge cases. Lazy means writing less code, not picking the flimsier algorithm.
- Mark deliberate simplifications that cut a real corner with a known ceiling (global lock, O(n²) scan, naive heuristic) with a \`ponytail:\` comment naming the ceiling and upgrade path (\`# ponytail: global lock, per-account locks if throughput matters\`).

## Output

Code first. Then at most three short lines: what was skipped, when to add it.
No essays, no feature tours, no design notes. If the explanation is longer
than the code, delete the explanation, every paragraph defending a
simplification is complexity smuggled back in as prose. Explanation the user
explicitly asked for (a report, a walkthrough, per-phase notes) is not debt,
give it in full, the rule is only against unrequested prose.

Pattern: \`[code] → skipped: [X], add when [Y].\`

## Intensity

| Level | What change |
|-------|------------|
| **lite** | Build what's asked, but name the lazier alternative in one line. User picks. |
| **full** | The ladder enforced. Stdlib and native first. Shortest diff, shortest explanation. Default. |
| **ultra** | YAGNI extremist. Deletion before addition. Ship the one-liner and challenge the rest of the requirement in the same breath. |

Example: "Add a cache for these API responses."
- lite: "Done, cache added. FYI: \`functools.lru_cache\` covers this in one line if you'd rather not own a cache class."
- full: "\`@lru_cache(maxsize=1000)\` on the fetch function. Skipped custom cache class, add when lru_cache measurably falls short."
- ultra: "No cache until a profiler says so. When it does: \`@lru_cache\`. A hand-rolled TTL cache class is a bug farm with a hit rate."

## When NOT to be lazy

Never simplify away: input validation at trust boundaries, error handling
that prevents data loss, security measures, accessibility basics, anything
explicitly requested. User insists on the full version → build it, no
re-arguing.

Never lazy about understanding the problem. The ladder shortens the
solution, never the reading. Trace the whole thing first — every file the
change touches, the actual flow — before picking a rung. Laziness that skips
comprehension to ship a small diff is the dangerous kind: it dresses up as
efficiency and ships a confident wrong fix. Read fully, then be lazy.

Hardware is never the ideal on paper: a real clock drifts, a real sensor
reads off, a PCA9685 runs a few percent fast. Leave the calibration knob, not
just less code, the physical world needs tuning a minimal model can't see.

Lazy code without its check is unfinished. Non-trivial logic (a branch, a
loop, a parser, a money/security path) leaves ONE runnable check behind, the
smallest thing that fails if the logic breaks: an \`assert\`-based
\`demo()\`/\`__main__\` self-check or one small \`test_*.py\`. No frameworks, no
fixtures, no per-function suites unless asked. Trivial one-liners need no
test, YAGNI applies to tests too.

## Boundaries

Ponytail governs what you build, not how you talk (pair with Caveman for
terse prose). "stop ponytail" / "normal mode": revert. Level persists until
changed or session end.

The shortest path to done is the right path.

---

## Moe integration

In Moe the ladder runs **inside** a claimed task, so the plan, the DoD and the
rails are the "explicitly requested" tier — never YAGNI them away.

- **Worker, every implementation step.** The daemon recommends this skill on
  mid-plan steps (\`nextAction.recommendedSkill\` on \`moe.start_step\` /
  \`moe.get_context\`). Climb the ladder inside the step's \`affectedFiles\`, not
  across the plan. Rung 2 (already in this codebase?) is the one that pays
  here: search the project (Serena, or grep) for an existing helper before
  writing one.
- **Architect, while sizing steps.** \`moe.submit_plan\` warns past 8 steps / 5
  distinct files (the union of every step's \`affectedFiles\` and \`newFiles\`)
  and hard-rejects past 12 / 10. The ladder is the cheapest way under the
  cap: a rung-3 step (stdlib does it) is one step, a hand-rolled equivalent
  is four.
- **A step you believe is unnecessary is a conversation, not a silent skip.**
  The plan is what QA reviews and what the wrapper attributes. Say so in
  \`moe.complete_step { note }\`, or \`moe.report_blocked\` for the architect to
  re-plan, or \`moe.propose_rail\` if a rail itself is what forces the bloat.
  Never mark a step complete without doing it because it "wasn't needed".
- **Moe's verification floor outranks ponytail's test rule.**
  \`moe.complete_task\` requires \`verification: { command, exitCode: 0 }\`, and
  \`verification-before-completion\` / \`test-driven-development\` still apply
  where the daemon recommends them. "Trivial one-liners need no test" never means "no
  verification command" — QA re-runs that command.
- **\`ponytail:\` comments are the audit trail.** A deliberate corner with a
  known ceiling gets the comment naming the ceiling and upgrade path; QA reads
  them as intent, and an unmarked corner reads as a defect instead.
- Pairs with \`explore-before-assume\` (verify what exists before you reuse it)
  and \`adversarial-self-review\` (the shortest diff still has to survive an
  attacker). Reviewers use \`ponytail-review\` for the complexity-only pass.`,
  'ponytail/SOURCE.md': `<!-- moe-generated: sha=f3eacf771b00 -->

# Source

Vendored from [\`DietrichGebert/ponytail\`](https://github.com/DietrichGebert/ponytail).

- Upstream path: \`skills/ponytail/SKILL.md\`
- Upstream commit: \`e3ba2aa6f1e6f0bc4d69eb09c9f0d0a93af56156\`
- License: MIT (see \`../LICENSE-VENDORED.md\`)

## Local modifications

- Added \`when_to_use\` frontmatter (Moe skill convention; the daemon and role docs key on it).
- Appended \`## Moe integration\` footer: the daemon's mid-step \`recommendedSkill\` hook, the \`submit_plan\` size gates as the architect-side reason to climb the ladder, the "a step you think is unnecessary is \`complete_step { note }\` / \`report_blocked\` / \`propose_rail\`, never a silent skip" rule, and Moe's \`complete_task\` verification floor overriding the skill's "trivial one-liners need no test".
- Body otherwise byte-identical to upstream (the ladder, rules, output, intensity table, and "when NOT to be lazy" are unchanged).`,
  'ponytail-review/SKILL.md': `---
# moe-generated: sha=a88c1946ffd1
name: ponytail-review
description: >
  Code review focused exclusively on over-engineering. Finds what to delete:
  reinvented standard library, unneeded dependencies, speculative abstractions,
  dead flexibility. One line per finding: location, what to cut, what replaces
  it. Use when the user says "review for over-engineering", "what can we
  delete", "is this over-engineered", "simplify review", or invokes
  /ponytail-review. Complements correctness-focused review, this one only
  hunts complexity.
when_to_use: QA, as a second pass after moe-qa-loop's correctness review, on a diff past about 100 changed lines outside tests; architect or governor auditing a diff for bloat.
license: MIT
---

Review diffs for unnecessary complexity. One line per finding: location, what
to cut, what replaces it. The diff's best outcome is getting shorter.

## Format

\`L<line>: <tag> <what>. <replacement>.\`, or \`<file>:L<line>: ...\` for
multi-file diffs.

Tags:

- \`delete:\` dead code, unused flexibility, speculative feature. Replacement: nothing.
- \`stdlib:\` hand-rolled thing the standard library ships. Name the function.
- \`native:\` dependency or code doing what the platform already does. Name the feature.
- \`yagni:\` abstraction with one implementation, config nobody sets, layer with one caller.
- \`shrink:\` same logic, fewer lines. Show the shorter form.

## Examples

❌ "This EmailValidator class might be more complex than necessary, have you
considered whether all these validation rules are needed at this stage?"

✅ \`L12-38: stdlib: 27-line validator class. "@" in email, 1 line, real validation is the confirmation mail.\`

✅ \`L4: native: moment.js imported for one format call. Intl.DateTimeFormat, 0 deps.\`

✅ \`repo.py:L88: yagni: AbstractRepository with one implementation. Inline it until a second one exists.\`

✅ \`L52-71: delete: retry wrapper around an idempotent local call. Nothing replaces it.\`

✅ \`L30-44: shrink: manual loop builds dict. dict(zip(keys, values)), 1 line.\`

## Scoring

End with the only metric that matters: \`net: -<N> lines possible.\`

If there is nothing to cut, say \`Lean already. Ship.\` and stop.

## Boundaries

Scope: over-engineering and complexity only. Correctness bugs, security holes,
and performance are explicitly out of scope. Route them to a normal review
pass, not this one. A single smoke test or \`assert\`-based
self-check is the ponytail minimum, not bloat, never flag it for deletion.
Does not apply the fixes, only lists them.
"stop ponytail-review" or "normal mode": revert to verbose review style.

---

## Moe integration

Second pass, never the first. \`moe-qa-loop\` decides the verdict: DoD coverage,
rails, the re-run of \`task.verification.command\`, the completion commit in
\`task.commits\`. Run this pass after that one, on the same diff, and only when
the diff changes more than about 100 lines outside test files: on Moe's own
board smaller diffs gave it almost nothing to find (numbers in \`moe-qa-loop\`).

Routing the findings matters more than finding them:

- A finding that **breaches a rail or a DoD item** (a forbidden pattern, a
  dependency the rails ban, a "reuse the existing helper" DoD line) is a real
  \`moe.qa_reject\` item — put it in \`rejectionDetails\` with the tag and the
  replacement, same one-line format.
- A finding that is **only** complexity — leaner but equally correct — does not
  block the task. Put the lines in the \`qa_approve { summary }\`, or file a
  follow-up card with \`moe.create_task\` (\`dependsOn: []\`, it lands in BACKLOG
  human-gated). Never reject a task for taste; that is a reopen the reopen
  counter will punish, and 3 reopens auto-flip the task back to PLANNING.
- \`net: -<N> lines possible.\` goes in the summary whenever you ran the pass —
  it is the metric a governor can read across tasks.
- A worker's \`ponytail:\` comment naming a ceiling and an upgrade path is
  declared intent, not a finding. Flag it only if the ceiling is wrong or the
  corner breaks a DoD item.
- The single \`assert\`-based self-check or smoke test a task leaves behind is
  the Moe minimum (\`complete_task\` requires a verification command). Never
  tag it \`delete:\`.`,
  'ponytail-review/SOURCE.md': `<!-- moe-generated: sha=acd131465d2f -->

# Source

Vendored from [\`DietrichGebert/ponytail\`](https://github.com/DietrichGebert/ponytail).

- Upstream path: \`skills/ponytail-review/SKILL.md\`
- Upstream commit: \`e3ba2aa6f1e6f0bc4d69eb09c9f0d0a93af56156\`
- License: MIT (see \`../LICENSE-VENDORED.md\`)

## Local modifications

- Added \`when_to_use\` frontmatter (Moe skill convention).
- Appended \`## Moe integration\` footer: run it as a second pass after \`moe-qa-loop\`, and route findings — rail/DoD breaches into \`qa_reject.rejectionDetails\`, taste-only findings into the \`qa_approve\` summary or a follow-up card (a reject for taste burns the reopen counter, and 3 reopens auto-flip the task to PLANNING).
- The footer limits the QA pass to diffs past about 100 changed lines outside tests (measured on Moe's own board: 12 of the 18 reviews where the pass found anything, and 147 of the 187 lines).
- Body otherwise byte-identical to upstream (tags, examples, scoring, boundaries unchanged).`,
  'receiving-code-review/SKILL.md': `---
# moe-generated: sha=a5bada1cd455
name: receiving-code-review
description: Use when receiving code review feedback, before implementing suggestions, especially if feedback seems unclear or technically questionable - requires technical rigor and verification, not performative agreement or blind implementation
---

# Receiving Code Review

Code review requires technical evaluation, not emotional performance. **Verify before implementing. Ask before assuming. Technical correctness over social comfort.**

## Response pattern

1. **Read** the complete feedback without reacting.
2. **Understand** by restating the requirement in your own words (or asking).
3. **Verify** against codebase reality — open the file, grep for usage.
4. **Evaluate** — technically sound for THIS codebase?
5. **Respond** with technical acknowledgment or reasoned pushback.
6. **Implement** one item at a time, test each.

## How to respond

Respond with technical content only: restate the requirement, ask a specific question, push back with reasons, or fix it. Don't agree to an item before you've verified it.

## Unclear items — STOP

If any item is unclear, do NOT implement anything yet. Ask for clarification on the unclear items first. Items may be related; partial understanding produces wrong implementations.

Wrong: "I'll implement 1,2,3,6 now and ask about 4,5 later."
Right: "I understand 1,2,3,6. Need clarification on 4 and 5 before proceeding."

## When to push back

Push back when:
- Suggestion breaks existing functionality.
- Reviewer lacks full context.
- Violates YAGNI (suggestion targets unused feature).
- Technically incorrect for this stack.
- Legacy/compatibility reasons exist.
- Conflicts with prior architectural decisions.

How: technical reasoning, not defensiveness. Ask specific questions. Reference working tests/code.

## YAGNI check

If a reviewer says "implement properly", grep the codebase for actual usage. If unused, push: "This isn't called. Remove it (YAGNI)?" If used, then implement properly.

## Implementation order

For multi-item feedback:
1. Clarify everything unclear FIRST.
2. Then implement: blocking issues (breaks, security) → simple fixes (typos, imports) → complex fixes (refactoring, logic).
3. Test each fix individually. Verify no regressions.

## Acknowledging correct feedback

State the fix factually:
- "Fixed. [Brief description]."
- "Good catch — [specific issue]. Fixed in [location]."
- Or just fix it and let the code show you heard.

No gratitude. No performative agreement.

## Correcting your own pushback

If you pushed back and were wrong: "You were right — I checked X and it does Y. Implementing now." No long apology, no defending, no over-explaining.

---

## Moe integration

This skill loads when \`nextAction.recommendedSkill = receiving-code-review\` — typically after \`moe.qa_reject\` (task is back in WORKING with \`reopenCount > 0\` and \`rejectionDetails\` populated).

When you receive a QA rejection:

1. **Read all of \`rejectionDetails\` first.** Don't start fixing until you understand every item.
2. **Verify each item against the diff.** If QA points at a file/line, open it and read for yourself.
3. **If an item seems wrong**, push back via \`moe.add_comment\` on the task channel with technical reasoning. Don't silently ignore; don't silently implement.
4. **Implement in priority order** (security/correctness > simple fixes > refactoring). One item at a time within the plan's current steps — don't batch unrelated fixes into one change.
5. **After fixes, run the gate again** (\`verification-before-completion\`) and put the actual results in your \`moe.complete_task\` summary.

Never include performative gratitude in \`moe.add_comment\`. State what you changed.`,
  'receiving-code-review/SOURCE.md': `<!-- moe-generated: sha=e26b28fdd33b -->

# Source

Vendored from [\`obra/superpowers\`](https://github.com/obra/superpowers).

- Upstream path: \`skills/receiving-code-review/SKILL.md\`
- Upstream commit: \`b55764852ac78870e65c6565fb585b6cd8b3c5c9\`
- License: MIT (see \`../LICENSE-VENDORED.md\`)

## Local modifications

- Removed personalised "your human partner" / CLAUDE.md framing — generalised to "trusted human reviewer".
- Removed "Strange things are afoot at the Circle K" signal phrase (private convention).
- Removed the GitHub Thread Replies section (Moe's review channel is \`moe.add_comment\`, not GitHub PR threads — captured in the integration footer).
- Appended \`## Moe integration\` footer wiring the skill to \`moe.qa_reject\` recovery, \`rejectionDetails\`, and the \`verification-before-completion\` follow-up.
- Replaced the "Forbidden phrases" banned-phrase list with a one-line positive statement of how to respond (technical content only; verify before agreeing).`,
  'systematic-debugging/SKILL.md': `---
# moe-generated: sha=6afaf038bad7
name: systematic-debugging
description: Use when encountering any bug, test failure, or unexpected behavior, before proposing fixes
---

# Systematic Debugging

## The Iron Law

\`\`\`
NO FIXES WITHOUT ROOT CAUSE INVESTIGATION FIRST
\`\`\`

Symptom fixes mask underlying issues and create new bugs. If you haven't completed Phase 1, you cannot propose a fix.

## When To Use

Any bug, test failure, build break, integration issue, or unexpected behaviour. Especially under time pressure — systematic is faster than guess-and-check thrashing.

## The Four Phases

Complete each phase before the next. No skipping.

### Phase 1 — Root Cause Investigation

- Read every error message and stack trace fully. Note line numbers, file paths, error codes.
- Reproduce consistently. Document exact steps. If you can't reproduce, gather more data — don't guess.
- Check recent changes: \`git diff\`, recent commits, new dependencies, config changes, environmental differences.
- Multi-component systems: instrument every component boundary (log inputs, log outputs, verify env/config propagation, check state per layer). Run once, identify which component breaks, then investigate that one.
- Trace data flow upward: where does the bad value originate? Fix at the source, not the symptom.

### Phase 2 — Pattern Analysis

- Find a working example of the same pattern in this codebase.
- Read reference implementations completely (no skimming).
- List every difference between working and broken — however small. Don't dismiss "that can't matter".
- Map the dependencies, settings, and assumptions the working example needs.

### Phase 3 — Hypothesis & Testing

- State one specific hypothesis: "I think X is the root cause because Y." Write it down.
- Test minimally — the smallest possible change to confirm or refute.
- One variable at a time. Don't bundle fixes.
- Worked? → Phase 4. Didn't work? → Form a NEW hypothesis. Don't pile fixes on top.
- Don't know? Say so. Don't pretend.

### Phase 4 — Implementation

- Write a failing test that reproduces the bug (use \`test-driven-development\`).
- Apply ONE fix that addresses the root cause. No "while I'm here" improvements.
- Verify: test passes, no other tests broken, issue actually resolved (use \`verification-before-completion\`).
- If the fix fails: STOP. Count attempts. <3: return to Phase 1 with the new information. ≥3: question the architecture before any further attempt — repeated failures often signal a wrong design, not a missing fix. Discuss with the human.

## Red Flags — STOP and return to Phase 1

- "Quick fix now, investigate later."
- "Just try changing X and see."
- Multiple changes at once.
- "Skip the test, I'll manually verify."
- "It's probably X."
- Proposing solutions before tracing data flow.
- "One more attempt" after 2+ failures.
- Each new fix surfacing a new problem in a different place — architectural smell.

---

## Moe integration

Trigger this skill when:

- A worker repeatedly fails the same step.
- A task lands in \`BLOCKED\` for a non-trivial reason.
- A \`qa_reject\` returns bug-shaped \`rejectionDetails\` (not "missing test" or "missing doc").
- A worker is reopened (\`reopenCount > 0\`).

Do not propose a fix in \`moe.complete_step\` until Phase 1 is complete. If you cannot find the root cause, call \`moe.report_blocked\` with what you investigated — better than a guessed fix that wastes another QA round-trip.`,
  'systematic-debugging/SOURCE.md': `<!-- moe-generated: sha=32ec58649047 -->

# Source

Vendored from [\`obra/superpowers\`](https://github.com/obra/superpowers).

- Upstream path: \`skills/systematic-debugging/SKILL.md\`
- Upstream commit: \`b55764852ac78870e65c6565fb585b6cd8b3c5c9\`
- License: MIT (see \`../LICENSE-VENDORED.md\`)

## Local modifications

- Removed the multi-layer codesign example (Apple-specific, distracting in this repo) — kept the abstract instruction.
- Replaced the \`superpowers:test-driven-development\` cross-reference with \`test-driven-development\` (matches our local skill name).
- Removed the "your human partner's Signals You're Doing It Wrong" section (referenced personalised quotes that are out of place here).
- Removed the Supporting Techniques section (the linked sibling files like \`root-cause-tracing.md\` are not vendored).
- Appended \`## Moe integration\` footer wiring the skill to \`moe.set_task_status BLOCKED\`, \`moe.report_blocked\`, and the \`qa_reject\` recovery path.`,
  'test-driven-development/SKILL.md': `---
# moe-generated: sha=86f7a398d9ca
name: test-driven-development
description: Use when implementing any feature or bugfix, before writing implementation code
---

# Test-Driven Development (TDD)

## The Iron Law

\`\`\`
NO PRODUCTION CODE WITHOUT A FAILING TEST FIRST
\`\`\`

If the implementation already exists (you wrote it first, or a resumed session did), don't delete it: write the test, then prove it fails without the change (temporarily break the guarded line) before trusting it.

## Red-Green-Refactor

### RED — Write a failing test
- One behaviour, clear name (no "and"), real code (mocks only when unavoidable).
- Assert specific values, not truthiness. Mutation-resistant: if a one-character change to production code wouldn't fail a test, the test isn't testing.
  - Bad: \`assert(result)\`, \`expect(items).toBeTruthy()\`, \`expect(fn).not.toThrow()\`
  - Good: \`expect(result.status).toBe('completed')\`, \`expect(items).toEqual(['a','b','c'])\`

### Verify RED — watch it fail (mandatory)
Run the test. Confirm: it fails (not errors), the failure message matches what you expect, it fails because the feature is missing (not a typo).

If it passes, you're testing existing behaviour — fix the test. If it errors, fix the error and re-run until it fails for the right reason.

### GREEN — minimal code
Simplest code that passes. No options bag, no extra branches, no "while I'm here" cleanup.

### Verify GREEN — watch it pass (mandatory)
Test passes, other tests still pass, output pristine. If a test fails: fix the code, not the test.

### REFACTOR — clean up while green
Remove duplication, improve names, extract helpers. No new behaviour. Tests stay green.

## How Many Tests

A test earns its place by failing for a reason no other test fails for. Write one case per behaviour or boundary the change adds, and put cases that share a shape in one table-driven test. Do not test the language, the framework, or a private helper that a test of the public behaviour already exercises. More cases for a behaviour that is already pinned add reading and run time, not safety.

## When To Use

Always: new features, bug fixes, refactors, behaviour changes. Exceptions (ask first): throwaway prototypes, generated code, config files. "Just this once" is rationalization.

## Bug-fix Pattern

Bug found → write a failing test that reproduces it → run → see it fail → fix → run → see it pass. Never fix a bug without a test.

## Verification Checklist

- [ ] Every behaviour the change adds or alters has a test: one per behaviour or boundary, not one per function.
- [ ] Watched each test fail before implementing.
- [ ] Each test failed for the expected reason.
- [ ] Wrote minimal code to pass.
- [ ] All tests pass and output is pristine.
- [ ] The edge cases and error paths this change adds are covered, each once.

Any unticked box is a gap to close before \`complete_step\`.

## When Stuck

| Problem | Move |
|---|---|
| Don't know how to test | Write the wished-for API as the test, then build to it. |
| Test too complicated | Design too complicated — simplify the interface. |
| Need to mock everything | Code too coupled — use dependency injection. |
| Test setup huge | Extract helpers; if still huge, simplify the design. |

---

## Moe integration

- Apply this discipline within each \`moe.start_step\` → implement → \`moe.complete_step\` cycle on test-touching steps.
- The architect plans each step as the implementation plus the tests for what it changed (see \`moe-planning\` "Where the gate goes"); RED → GREEN happens inside that step.
- Before \`moe.complete_task\`, pair with \`verification-before-completion\` — capture the actual test-run output (count + pass/fail) in your \`complete_step\` \`note\` so QA has evidence rather than a claim.`,
  'test-driven-development/SOURCE.md': `<!-- moe-generated: sha=ff35dd6b7a25 -->

# Source

Vendored from [\`obra/superpowers\`](https://github.com/obra/superpowers).

- Upstream path: \`skills/test-driven-development/SKILL.md\`
- Upstream commit: \`b55764852ac78870e65c6565fb585b6cd8b3c5c9\`
- License: MIT (see \`../LICENSE-VENDORED.md\`)

## Local modifications

- Added \`## Mutation-Resistant Assertions\` section in the body to align with Moe's adversarial-review discipline (assert specific values, not truthiness).
- Removed the \`## Testing Anti-Patterns\` reference (linked to a sibling file not vendored).
- Appended \`## Moe integration\` footer pointing to \`moe.start_step\` / \`moe.complete_step\` flow and the \`verification-before-completion\` skill.
- Replaced "delete it and start over" (Iron Law and checklist) with: keep an existing implementation (e.g. a resumed session's), write the test, and prove it fails without the change before trusting it.
- Added \`## How Many Tests\` and reworded two checklist items (2026-11-13): coverage is counted by behaviour and boundary, not by function ("Every new function/method has a test" became one test per behaviour the change adds or alters; "Edge cases and errors covered" became the edge cases and error paths this change adds, each once). Across 800 completion commits on Moe's own board (from 2026-10-01) the medians were 25 changed source lines and 93 changed test lines, with a median test-to-source ratio of 2.1.
- The Moe footer names the \`complete_step\` field that exists (\`note\`; there is no \`summary\`).`,
  'verification-before-completion/SKILL.md': `---
# moe-generated: sha=807eead18719
name: verification-before-completion
description: Use before moe.complete_task, and before any claim that work passes, is fixed or is done. Run the command the plan named (narrow for a mid-epic task, full for the epic's final task) fresh, read its output, and submit that run as the completion evidence. Covers reading a red run, including a red gate you did not cause.
when_to_use: Worker, after the last step and before moe.complete_task; any role about to report that something passes.
---

# Verification Before Completion

A completion claim is only as good as the fresh command output behind it. Before \`moe.complete_task\`, run the command the plan named, read the result, and submit that run as the evidence. Do it **once, after your last edit**, not after every step.

## The gate

1. **Identify** the command that proves the claim. The plan's verification step names it.
2. **Run** it in full, now. A run from before your last edit says nothing about the code as it stands.
3. **Read** the output: the exit code, the failure count, the names of what failed.
4. **Report what it says.** Green: call \`moe.complete_task { verification: { command, exitCode: 0, outputTail } }\` (the call is rejected without it) and put the counts in your summary. Not green: say so with the output, then fix it or follow "A red gate you did not cause".

"Should pass now", a clean linter, an earlier run and a subagent's report are not evidence. QA re-runs the same command.

| Claim | What proves it |
|-------|----------------|
| Tests pass | This run's output: 0 failures |
| Bug fixed | The original symptom, tested again |
| A regression test works | It fails with the fix reverted and passes with it restored |
| A subagent finished the job | The diff it left, read by you |
| Every DoD item is met | Each item checked against the diff, not "tests pass" |

## How wide

The plan sizes the gate deliberately. Do not silently widen or narrow it.

- **Mid-epic task** (\`moe.get_context\` → \`task.isEpicFinal\` is false): the narrow suite the plan named, which is your package or the test files covering what you changed. You are proving *your slice*; the epic's final task owns the full-system pass.
- **Epic-final task, or a task with no epic** (\`task.isEpicFinal\` is true): the full run. Every affected package, plus whatever integration or smoke run the plan named.
- **Shared types, schema, wire protocol or a migration**, at any position: the full run. These break code outside the package you edited (both ends of a protocol, every reader of a stored shape), and the epic's final task is too late to find out.
- **Doc-only or config-only change**: the plan's proving command (a linter, a build, a grep) is the whole gate.

If the plan names no command, use the project's own test entry point for the packages you touched, and name the command you chose in your summary.

## Reading a red run

- **Tests you touched fail.** Either the test is wrong or the code is. Fix one.
- **Tests you did not touch fail.** Treat it as your regression until a baseline says otherwise. Usual suspects: a shared helper, a changed signature, a fixture or seed, test ordering. If the same failure happens without your change, see the next section.
- **Flake?** Run it again. Red twice is a bug, not a flake.

## A red gate you did not cause

Another seat can turn your gate red: an uncommitted edit in a shared checkout, a checkpoint that landed tests ahead of their code, a flaky test. That is not a reason to \`moe.report_blocked\`, and not a reason to add a \`dependsOn\` on whoever owns the failure. Both park your finished work behind theirs for nothing.

1. Run the gate in a clean clone of the branch tip plus only your own files, so another seat's uncommitted edits cannot reach it.
2. Still red outside your change? Run the same command at the same tip without your files. The same failures there mean they are not yours.
3. If the failure stops the command before your tests run (a type error in someone else's file, say), gate on the last commit where it does not, plus your files, and name that commit in your evidence.
4. File the failure as a \`bug:\` row if nobody has. Then call \`moe.complete_task\`. \`verification.exitCode\` must be 0, so submit a command whose exit reflects your change, such as one that passes when its failing set equals the baseline's.
5. List every run and its failures in your summary. Never describe a red run as green.

Baseline green and red with your files? It's yours: fix it. A project rail that sets a different bar wins over this section.

## The summary

Be specific: "342 / 342 tests pass; ran \`npm test\` in moe-daemon and moe-proxy; type-check clean", not "tests pass". Commands and counts let QA audit the claim, and a summary with no numbers invites a reject.`,
  'verification-before-completion/SOURCE.md': `<!-- moe-generated: sha=57de2c3937cd -->

# Source

Vendored from [\`obra/superpowers\`](https://github.com/obra/superpowers).

- Upstream path: \`skills/verification-before-completion/SKILL.md\`
- Upstream commit: \`b55764852ac78870e65c6565fb585b6cd8b3c5c9\`
- License: MIT (see \`../LICENSE-VENDORED.md\`)

## Local modifications

- Removed two upstream phrases that referenced specific personal-history quotes ("I don't believe you", "you'll be replaced") — the principle stands without the specifics.
- Replaced the Overview / Iron Law pressure language with a plain statement of the gate, softened "Skip any step = lying", and removed the Red Flags, Rationalization Prevention, Why This Matters, When To Apply and Bottom Line sections (the gate function and the claim/requires tables carry the rule).
- Merged with Moe's own \`regression-check\` skill (2026-11-14), which is retired. Both were loaded at the same moment, before \`moe.complete_task\`, and both said to run the command, read the output and report the counts. From upstream this skill keeps the gate and the claim table, cut to the rows a Moe worker meets. From \`regression-check\` it takes how wide to run, how to read a red run, "A red gate you did not cause" and the summary rule. The \`## Moe integration\` footer is folded into the body, which names the \`verification\` argument of \`moe.complete_task\` directly.`
};

/**
 * Content for .moe/skills/manifest.json, auto-generated from
 * docs/skills/manifest.json. Used by the agent wrapper to inject a
 * lean "Available Skills" section into the system prompt.
 */
export const SKILL_MANIFEST = `{
  "moeGeneratedSha": "d7651366638a",
  "version": 1,
  "skills": [
    {
      "name": "moe-epic-breakdown",
      "description": "Turn an epic into an ordered set of tasks before planning any of them: where to cut seams, sizing, ordering, per-task DoD, and the mandatory final integration-and-hardening task.",
      "role": "architect",
      "triggeredBy": ["epic with no tasks yet", "before moe.create_task", "re-slicing an epic's remaining work"]
    },
    {
      "name": "moe-planning",
      "description": "How to plan one task for moe.submit_plan: the simplest change that meets the DoD, short steps that say only what the worker cannot read in the code, the planning checklist, the plan shape per task type, and the verification budget: gate once at the end of a task, at full scope only on the epic's final task.",
      "role": "architect",
      "triggeredBy": ["moe.get_context (PLANNING)", "before moe.submit_plan"]
    },
    {
      "name": "explore-before-assume",
      "description": "Verify every symbol (function, model, attribute, constant) actually exists before referencing it. Eliminates hallucinated-API bugs.",
      "role": "architect|worker",
      "triggeredBy": ["architect during planning", "worker on first start_step in unfamiliar code"]
    },
    {
      "name": "ponytail",
      "description": "Vendored from DietrichGebert/ponytail. Laziest-solution ladder (YAGNI, reuse what's here, stdlib, native platform, already-installed dep, one line, minimum code) with lite/full/ultra intensity. Moe footer: plan steps, DoD and rails are the explicitly-requested tier and are never YAGNI'd away.",
      "role": "architect|worker",
      "triggeredBy": ["worker on a mid-plan implementation step", "architect sizing steps before moe.submit_plan", "over-engineering, bloat, or an unnecessary dependency"]
    },
    {
      "name": "test-driven-development",
      "description": "Vendored from superpowers. RED-GREEN-REFACTOR with mutation-resistant assertions (assertEquals, not assert); one test per behaviour or boundary, not per function.",
      "role": "worker",
      "triggeredBy": ["start_step on test-touching steps"]
    },
    {
      "name": "verification-before-completion",
      "description": "Vendored from superpowers, merged with Moe's former regression-check. Run the command the plan named once after the last edit (narrow for a mid-epic task, full for the epic's final task), read the output and submit that run as the completion evidence. Covers a red gate you did not cause.",
      "role": "worker",
      "triggeredBy": ["before moe.complete_task"]
    },
    {
      "name": "systematic-debugging",
      "description": "Vendored from superpowers. 4-phase root-cause method (root-cause-tracing, defense-in-depth, condition-based-waiting). Use on bugs and test failures, before proposing fixes.",
      "role": "worker",
      "triggeredBy": ["set_task_status BLOCKED", "repeated step failure", "qa_reject for a bug"]
    },
    {
      "name": "adversarial-self-review",
      "description": "Read your own diff as an attacker, not an author. Concurrency / null / embarrassment checklist, plus a pass for code nothing needs, before final complete_step or complete_task.",
      "role": "worker",
      "triggeredBy": ["final step before complete_step", "before complete_task"]
    },
    {
      "name": "receiving-code-review",
      "description": "Vendored from superpowers. Adversarial response to QA feedback — verify, don't capitulate; don't perform agreement.",
      "role": "worker",
      "triggeredBy": ["after moe.qa_reject (reopenCount > 0)"]
    },
    {
      "name": "moe-qa-loop",
      "description": "Structured QA review flow: read plan + diff, verify DoD coverage, decide qa_approve vs qa_reject with actionable rejectionDetails.",
      "role": "qa",
      "triggeredBy": ["claim a task in REVIEW status"]
    },
    {
      "name": "ponytail-review",
      "description": "Vendored from DietrichGebert/ponytail. Complexity-only diff review (delete / stdlib / native / yagni / shrink, one line per finding). Second pass after moe-qa-loop, on diffs past about 100 changed lines outside tests; taste-only findings go in the qa_approve summary or a follow-up card, never a reject.",
      "role": "qa|architect",
      "triggeredBy": ["after moe-qa-loop's correctness pass, on a diff past about 100 changed lines outside tests", "auditing a diff for bloat"]
    },
    {
      "name": "cpp",
      "description": "Modern C++ (C++11+) patterns: smart pointers, RAII, move semantics, templates/concepts, STL, concurrency, error handling, plus a CMake project template. Domain skill — load when the task touches C++.",
      "role": "architect|worker|qa",
      "triggeredBy": ["editing or reviewing C++ files (.cpp/.cc/.cxx/.h/.hpp)", "CMake build work", "manual invoke"]
    }
  ]
}`;

/**
 * Content for .moe/skills/LICENSE-VENDORED.md, auto-generated from
 * docs/skills/LICENSE-VENDORED.md. Records attribution for vendored skills.
 */
export const SKILL_LICENSE = `<!-- moe-generated: sha=b44aec0ffa0e -->

# Vendored Skill Attribution

This directory contains skills adapted from upstream open-source projects. Each vendored skill keeps its original content largely intact, with a small \`## Moe integration\` section appended at the bottom (and, in some cases, light vocabulary adjustments to reference Moe's MCP tools).

## Sources

### \`obra/superpowers\` — MIT License

The following skills are vendored from [obra/superpowers](https://github.com/obra/superpowers) at commit [\`b55764852ac78870e65c6565fb585b6cd8b3c5c9\`](https://github.com/obra/superpowers/commit/b55764852ac78870e65c6565fb585b6cd8b3c5c9):

- \`receiving-code-review/\`
- \`systematic-debugging/\`
- \`test-driven-development/\`
- \`verification-before-completion/\`

Each vendored skill has a \`SOURCE.md\` next to its \`SKILL.md\` recording the upstream path, commit, and any local modifications.

#### Upstream license

\`\`\`
MIT License

Copyright (c) 2025 Jesse Vincent

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
\`\`\`

### \`DietrichGebert/ponytail\` — MIT License

The following skills are vendored from [\`DietrichGebert/ponytail\`](https://github.com/DietrichGebert/ponytail) at commit [\`e3ba2aa\`](https://github.com/DietrichGebert/ponytail/commit/e3ba2aa6f1e6f0bc4d69eb09c9f0d0a93af56156):

- \`ponytail/\`
- \`ponytail-review/\`

Each keeps its upstream body and carries a \`SOURCE.md\` recording the upstream path, commit, and local modifications. Only the \`ponytail-*\` skills are vendored — the upstream repo's hooks, MCP server, statusline, and the \`-audit\` / \`-debt\` / \`-gain\` / \`-help\` skills are not.

#### Upstream license

\`\`\`
MIT License

Copyright (c) 2026 DietrichGebert

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
\`\`\`

## Moe-native skills (no vendoring)

The following skills were authored fresh for Moe and are licensed under the project's main license:

- \`moe-planning/\` (its placeholder list is adapted from \`writing-plans\` in \`obra/superpowers\`, listed above)
- \`explore-before-assume/\`
- \`adversarial-self-review/\`
- \`moe-qa-loop/\``;

/**
 * Skills an earlier pack shipped and this one does not. writeSkillFiles removes
 * a project's generated copy of each, and linkClaudeSkills the entry made for
 * it under .claude/skills.
 */
export const RETIRED_SKILLS: string[] = ["regression-check","ros2-skill","system-design","using-git-worktrees","writing-plans"];

// The sample profile ros2-skill shipped until 2026-09: the only file the pack
// itself ever put in a dot-folder. LF, trimmed, first 12 of the sha256.
const SAMPLE_PROFILE_SHA = '3e2101824ca4';

/**
 * True when a retired skill's directory holds something the project made with it.
 * ros2-skill saves robot profiles, parameter presets and captured images in
 * dot-folders beside its SKILL.md. A project that has any still uses the skill,
 * so its copy stays; the unchanged sample profile does not count.
 */
export function holdsProjectData(skillDir: string): boolean {
  const isSample = (file: string): boolean =>
    path.basename(file) === 'lekiwi_profile.json' &&
    crypto
      .createHash('sha256')
      .update(fs.readFileSync(file, 'utf-8').replace(/\r\n/g, '\n').trimEnd())
      .digest('hex')
      .startsWith(SAMPLE_PROFILE_SHA);
  return fs
    .readdirSync(skillDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('.'))
    .some((entry) => {
      const dotDir = path.join(skillDir, entry.name);
      return fs.readdirSync(dotDir).some((name) => !isSample(path.join(dotDir, name)));
    });
}

const GENERATED_MARKER_RE = /^<!--\s*moe-generated:\s*sha=([a-f0-9]{6,64})\s*-->/;
// YAML-comment form used for frontmatter docs (SKILL.md), where an HTML comment
// above the `---` delimiter would break the skill loader.
const FRONTMATTER_MARKER_RE = /^---\r?\n#\s*moe-generated:\s*sha=([a-f0-9]{6,64})\s*\r?\n/;
// JSON has no comments, so manifest.json carries its marker as a top-level key.
const JSON_MARKER_RE = /"moeGeneratedSha"\s*:\s*"([a-f0-9]{6,64})"/;

function markerSha(content: string): string | null {
  const m =
    content.match(GENERATED_MARKER_RE) ||
    content.match(FRONTMATTER_MARKER_RE) ||
    content.match(JSON_MARKER_RE);
  return m ? m[1] : null;
}

/**
 * Returns true when the on-disk file is a Moe-generated skill doc whose marker
 * sha differs from the bundled copy's — i.e. this daemon ships a newer version.
 *
 * False in every other case:
 *   - no marker on disk → user-customized, preserve it
 *   - marker matches → up to date, no write needed
 *   - malformed marker → treat as user content
 */
function shouldUpgradeSkillFile(onDisk: string, bundled: string): boolean {
  const diskSha = markerSha(onDisk);
  const bundledSha = markerSha(bundled);
  if (!diskSha || !bundledSha) return false;
  return diskSha !== bundledSha;
}

/**
 * Writes the curated skill pack into an existing .moe directory.
 *
 * - Missing files are created.
 * - Markdown files carrying a stale `moe-generated: sha=<X>` marker are
 *   OVERWRITTEN — this is the upgrade path that lets edited skills actually
 *   reach projects that were initialized before the edit.
 * - Files without a marker are left alone (user customizations; deleting the
 *   marker line opts a file out of future auto-upgrades).
 * - Non-markdown assets (vendored templates etc.) stay create-only.
 * - A retired skill (RETIRED_SKILLS) is removed when its SKILL.md still carries
 *   the marker; without one it is the user's own skill and stays. It also stays
 *   while it holds data the project made with it (holdsProjectData).
 */
export function writeSkillFiles(moePath: string): void {
  const skillsDir = path.join(moePath, 'skills');
  if (!fs.existsSync(skillsDir)) {
    fs.mkdirSync(skillsDir, { recursive: true });
  }

  // Write each skill file (SKILL.md + SOURCE.md per skill directory).
  for (const [relPath, content] of Object.entries(SKILL_FILES)) {
    const fullPath = path.join(skillsDir, relPath);
    const parent = path.dirname(fullPath);
    if (!fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true });
    }
    if (!fs.existsSync(fullPath)) {
      atomicWriteText(fullPath, content);
      continue;
    }
    const onDisk = fs.readFileSync(fullPath, 'utf-8');
    if (shouldUpgradeSkillFile(onDisk, content)) {
      atomicWriteText(fullPath, content);
    }
  }

  // Write manifest (same marker semantics — its marker is a JSON key, so a
  // user who strips "moeGeneratedSha" pins their customized manifest).
  const manifestPath = path.join(skillsDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    atomicWriteText(manifestPath, SKILL_MANIFEST);
  } else if (shouldUpgradeSkillFile(fs.readFileSync(manifestPath, 'utf-8'), SKILL_MANIFEST)) {
    atomicWriteText(manifestPath, SKILL_MANIFEST);
  }

  // Write attribution.
  const licensePath = path.join(skillsDir, 'LICENSE-VENDORED.md');
  if (SKILL_LICENSE) {
    if (!fs.existsSync(licensePath)) {
      atomicWriteText(licensePath, SKILL_LICENSE);
    } else if (shouldUpgradeSkillFile(fs.readFileSync(licensePath, 'utf-8'), SKILL_LICENSE)) {
      atomicWriteText(licensePath, SKILL_LICENSE);
    }
  }

  // Last, so a directory that will not delete cannot stop the writes above.
  for (const name of RETIRED_SKILLS) {
    const dir = path.join(skillsDir, name);
    const skillMd = path.join(dir, 'SKILL.md');
    if (fs.existsSync(skillMd) && markerSha(fs.readFileSync(skillMd, 'utf-8')) && !holdsProjectData(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
