---
section: Fixed
---

References of a Terraform resource, data source or module now include `resource.aws_vpc.main` and `depends_on = ["aws_vpc.main"]`. These uses were missing, although the list was called complete.
