#pragma once
namespace fieldlib {
class Sheet {
public:
  void Grow(int by); // @def sheetGrow=Grow
  Sheet* next_; // @def sheetNext=next_
};
class Decoy {
public:
  void Grow(int by); // @def decoyGrow=Grow
  Sheet* sheet_; // @def decoySheet=sheet_
};
class Base {
protected:
  Sheet* base_; // @def baseSheet=base_
};
class Book : public Base {
public:
  void Run(int i);
  void Inline() { sheet_->Grow(1); } // @goto sheetGrow=Grow @not-ref decoyGrow
private:
  Sheet* sheet_; // @def bookSheet=sheet_ @coverage bookSheet complete
  Sheet pages_[4]; // @def pages=pages_
};
}
