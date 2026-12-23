#include "fields.hpp"
namespace fieldlib {
void Book::Run(int i) {
  sheet_->Grow(1); // @goto bookSheet=sheet_ @goto sheetGrow=Grow
  this->sheet_->next_->Grow(2); // @goto sheetNext=next_ @not-ref decoyGrow
  pages_[i].Grow(3); // @goto pages=pages_ @ref sheetGrow
  base_->Grow(4); // @goto baseSheet=base_
  Decoy* sheet_ = nullptr;
  sheet_->Grow(5); // @not-ref bookSheet @goto decoyGrow=Grow
}
}
