---
section: Fixed
---

C++ type rename previews now include proven `using` declarations, `using` alias targets, `typedef` targets, and qualified type names in the declaring file without changing distinct alias names. If an indirect include may hide a type use, the preview is unsafe rather than claiming all uses were found. Class rename previews are also unsafe when the class declares a constructor or destructor.
