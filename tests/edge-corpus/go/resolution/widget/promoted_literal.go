//go:build go1.27

package widget

type RemoteFlags struct {
	RemoteListenTimeout int // @def RemoteListenTimeout @coverage RemoteListenTimeout partial
}

type application struct{ RemoteFlags }

func newApplication() *application {
	return &application{
		RemoteListenTimeout: 1, // @goto RemoteListenTimeout @known-gap promoted_struct_literal_key observed=not_found
	}
}
