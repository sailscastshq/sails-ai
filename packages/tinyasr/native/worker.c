/* SPDX-License-Identifier: MIT
 * Original Sails AI worker using TinyASR's public C API. No ASR model/runtime embedded.
 */
#include "tinyasr.h"
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifndef TINYASR_PIN
#error "Build with the verified TinyASR source revision."
#endif
#define MAX_SAMPLES (16000u * 120u)
#define IO_SAMPLES 4096u

static void drain(tinyasr_file *file) {
  const char *piece;
  while ((piece = tinyasr_file_next(file)) != NULL) {
    if (fputs(piece, stdout) == EOF || fputc('\n', stdout) == EOF) {
      exit(4);
    }
  }
}

int main(int argc, char **argv) {
  if (tinyasr_version() != 10) return 2;
  if (argc == 2 && strcmp(argv[1], "--version") == 0) {
    printf("tinyasr-worker/1 abi=10 runtime=%s\n", TINYASR_PIN);
    return 0;
  }
  if (argc != 6 || (strcmp(argv[1], "probe") != 0 && strcmp(argv[1], "transcribe") != 0) ||
      strcmp(argv[4], "en") != 0) return 2;
  char *end = NULL;
  long threads = strtol(argv[5], &end, 10);
  if (!end || *end || threads < 1 || threads > 4) return 2;
  char err[512] = {0};
  tinyasr_models *models = tinyasr_load_file(argv[2], argv[3], err, sizeof err);
  if (!models) return 3;
  tinyasr_set_threads(models, (uint32_t)threads);
  tinyasr_file *file = tinyasr_file_new(models, argv[4], 0, err, sizeof err);
  if (!file) { tinyasr_free(models); return 3; }
  if (strcmp(argv[1], "probe") == 0) {
    tinyasr_file_free(file);
    tinyasr_free(models);
    return 0;
  }
  uint8_t bytes[2 * IO_SAMPLES];
  float pcm[IO_SAMPLES];
  size_t total = 0;
  int rc = 0;
  for (;;) {
    size_t n = fread(bytes, 1, sizeof bytes, stdin);
    if (!n) {
      if (ferror(stdin)) rc = 4;
      break;
    }
    if (n % 2 != 0 || total + n / 2 > MAX_SAMPLES) { rc = 2; break; }
    size_t samples = n / 2;
    for (size_t i = 0; i < samples; ++i) {
      int32_t value = (int32_t)bytes[2 * i] | ((int32_t)bytes[2 * i + 1] << 8);
      if (value >= 32768) value -= 65536;
      pcm[i] = (float)value / 32768.0f;
    }
    total += samples;
    tinyasr_file_push(file, pcm, samples);
    drain(file);
  }
  if (!total) rc = 2;
  if (!rc) {
    tinyasr_file_finish(file);
    drain(file);
  }
  memset(bytes, 0, sizeof bytes);
  memset(pcm, 0, sizeof pcm);
  tinyasr_file_free(file);
  tinyasr_free(models);
  if (fflush(stdout) != 0) rc = 4;
  return rc;
}
