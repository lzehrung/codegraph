#pragma once
#include <exception>
namespace /*#namespace*/app {
struct /*#base*/Base {
  virtual int /*#baseRun*/run() const { return 3; }
};
struct /*#row*/Row : /*@base*/Base, std::/*^*/exception {
  int /*#runDecl*/run() const override;
  const char *what() const noexcept override;
};
enum class /*#mode*/Mode { /*#ready*/ready };
template <class /*#typeParam*/T> struct /*#box*/Box { /*@typeParam*/T value; };
int /*#overInt*/pick(int);
int /*#overDouble*/pick(double);
}
#define /*#macro*/PASS(argument) (argument)
